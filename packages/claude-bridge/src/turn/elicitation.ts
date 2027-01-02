// Unified Claude SDK MCP Elicitation bridge supporting both `form` (JSON Schema) and validated
// `http`/`https` `url` modes, mapping requests into Pamu's `InteractionDock` and translating replies
// back into MCP `ElicitationResult` (`accept` / `decline` / `cancel`).
// Mirrors `core/adapters/support/src/elicitation.rs` (`MAX_ELICITATION_QUESTIONS`, schema/URL rules).
import { randomUUID } from "node:crypto";
import type {
  ElicitationRequest,
  ElicitationResult,
  OnElicitation,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionOption,
  InteractionReply,
  Question,
  QuestionAnswer,
} from "@pamu/contracts";
import { MAX_PENDING_INTERACTION_REQUESTS } from "@/state";
import { collectReply, type InteractionHostContext } from "./interactions";

/** Upper bound on structured form questions accepted from a single MCP elicitation request. */
export const MAX_ELICITATION_QUESTIONS = 32;

type ElicitationFieldKind =
  | { type: "string" }
  | { type: "singleChoice" }
  | { type: "multiChoice"; minItems?: number; maxItems?: number }
  | { type: "boolean" }
  | { type: "integer"; min?: number; max?: number }
  | { type: "number"; min?: number; max?: number };

interface ElicitationFieldSpec {
  id: string;
  kind: ElicitationFieldKind;
  required: boolean;
}

type JsonRecord = Record<string, unknown>;

// Narrow type guard verifying a value is a non-null plain JSON object.
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reads a trimmed non-empty string field from a JSON record, returning undefined when absent.
function readTrimmedString(
  record: JsonRecord,
  key: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Reads a finite numeric field from a JSON record, returning undefined when invalid.
function readFiniteNumber(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

// Reads a non-negative integer field from a JSON record, returning undefined when invalid.
function readNonNegInt(record: JsonRecord, key: string): number | undefined {
  const value = readFiniteNumber(record, key);
  return value !== undefined && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

// Validates a URL-mode MCP elicitation target, permitting only `http://` or `https://` with host.
export function validateElicitationUrl(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    ) {
      return parsed.toString();
    }
  } catch {
    // Reject malformed URLs below.
  }
  return null;
}

// Formats locale-neutral minimum/maximum constraints (`[min..max]`, `[>= min]`, `[<= max]`).
function formatBoundHint(
  prefix: string,
  min: number | undefined,
  max: number | undefined,
): string | undefined {
  if (min !== undefined && max !== undefined)
    return `[${prefix}${min}..${max}]`;
  if (min !== undefined) return `[${prefix}>= ${min}]`;
  if (max !== undefined) return `[${prefix}<= ${max}]`;
  return undefined;
}

// Composes a concise question prompt combining optional intro, title/key, description, and bounds.
function formatFieldPrompt(
  key: string,
  title: string | undefined,
  description: string | undefined,
  intro: string | undefined,
  rangeHint: string | undefined,
): string {
  const label = title || key;
  const parts: string[] = [];
  if (intro && intro !== label) parts.push(intro);
  parts.push(label);
  if (description && description !== label) parts.push(description);
  if (rangeHint) parts.push(rangeHint);
  return parts.join("\n");
}

// Extracts choice options from `oneOf`, `anyOf`, or `enum`/`enumNames` JSON Schema keywords.
function parseChoiceOptions(schema: JsonRecord): InteractionOption[] | null {
  const unionItems = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (unionItems) {
    const options: InteractionOption[] = [];
    for (const item of unionItems) {
      if (!isRecord(item) || typeof item.const !== "string") continue;
      const id = item.const;
      const label = readTrimmedString(item, "title") ?? id;
      const description =
        typeof item.description === "string" ? item.description : null;
      options.push({ id, label, description });
    }
    return options.length > 0 ? options : null;
  }
  if (!Array.isArray(schema.enum)) return null;
  const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  const options: InteractionOption[] = [];
  for (let i = 0; i < schema.enum.length; i += 1) {
    const val = schema.enum[i];
    if (typeof val !== "string") continue;
    const rawName = enumNames[i];
    const label =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : val;
    options.push({ id: val, label, description: null });
  }
  return options.length > 0 ? options : null;
}

// Computes deterministic field order: `_meta.fieldOrder`/`order`, then `required`, then remainder.
function resolveFieldOrder(schema: JsonRecord, props: JsonRecord): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (key: unknown) => {
    if (
      typeof key === "string" &&
      Object.hasOwn(props, key) &&
      !seen.has(key)
    ) {
      seen.add(key);
      ordered.push(key);
    }
  };
  if (isRecord(schema._meta)) {
    const metaOrder = Array.isArray(schema._meta.fieldOrder)
      ? schema._meta.fieldOrder
      : Array.isArray(schema._meta.order)
        ? schema._meta.order
        : [];
    for (const item of metaOrder) push(item);
  }
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) push(key);
  }
  for (const key of Object.keys(props)) push(key);
  return ordered;
}

// Converts a `string` JSON-Schema property into a single-choice or text `Question`.
function convertStringProperty(
  key: string,
  prop: JsonRecord,
  prompt: string,
  sensitive: boolean,
  required: boolean,
): { question: Question; spec: ElicitationFieldSpec } | null {
  const declaresChoices =
    Object.hasOwn(prop, "enum") ||
    Object.hasOwn(prop, "oneOf") ||
    Object.hasOwn(prop, "anyOf");
  const options = parseChoiceOptions(prop);
  if (options) {
    return {
      question: {
        id: key,
        prompt,
        options,
        multiple: false,
        allowsText: false,
        sensitive: false,
        required,
      },
      spec: { id: key, kind: { type: "singleChoice" }, required },
    };
  }
  if (declaresChoices) return null;
  return {
    question: {
      id: key,
      prompt,
      options: [],
      multiple: false,
      allowsText: true,
      sensitive,
      required,
      textFormat: "text",
    },
    spec: { id: key, kind: { type: "string" }, required },
  };
}

// Converts an `integer` or `number` JSON-Schema property into a bounded numeric `Question`.
function convertNumberProperty(
  key: string,
  prop: JsonRecord,
  propType: "integer" | "number",
  title: string | undefined,
  description: string | undefined,
  intro: string | undefined,
  required: boolean,
): { question: Question; spec: ElicitationFieldSpec } {
  const min = readFiniteNumber(prop, "minimum");
  const max = readFiniteNumber(prop, "maximum");
  const prompt = formatFieldPrompt(
    key,
    title,
    description,
    intro,
    formatBoundHint("", min, max),
  );
  const kind: ElicitationFieldKind =
    propType === "integer"
      ? { type: "integer", min, max }
      : { type: "number", min, max };
  return {
    question: {
      id: key,
      prompt,
      options: [],
      multiple: false,
      allowsText: true,
      sensitive: false,
      required,
      textFormat: propType,
      ...(min !== undefined ? { minValue: min } : {}),
      ...(max !== undefined ? { maxValue: max } : {}),
    },
    spec: { id: key, kind, required },
  };
}

// Converts an `array` JSON-Schema property into a multi-select `Question`.
function convertArrayProperty(
  key: string,
  prop: JsonRecord,
  title: string | undefined,
  description: string | undefined,
  intro: string | undefined,
  required: boolean,
): { question: Question; spec: ElicitationFieldSpec } | null {
  if (!isRecord(prop.items)) return null;
  const options = parseChoiceOptions(prop.items);
  if (!options) return null;
  const minItems = readNonNegInt(prop, "minItems");
  const maxItems = readNonNegInt(prop, "maxItems");
  const prompt = formatFieldPrompt(
    key,
    title,
    description,
    intro,
    formatBoundHint("select ", minItems, maxItems),
  );
  return {
    question: {
      id: key,
      prompt,
      options,
      multiple: true,
      allowsText: false,
      sensitive: false,
      required,
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    },
    spec: {
      id: key,
      kind: { type: "multiChoice", minItems, maxItems },
      required,
    },
  };
}

type SupportedPropertyType =
  "string" | "boolean" | "integer" | "number" | "array";

// Checks whether a JSON-Schema type name is one of the supported elicitation scalar/array types.
function isSupportedPropertyType(
  value: string,
): value is SupportedPropertyType {
  return (
    value === "string" ||
    value === "boolean" ||
    value === "integer" ||
    value === "number" ||
    value === "array"
  );
}

// Resolves a JSON-Schema `type` string or single-scalar/array + `"null"` union into its base type and nullability.
function resolvePropertyType(
  rawType: unknown,
): { propType: SupportedPropertyType; allowsNull: boolean } | null {
  if (typeof rawType === "string") {
    return isSupportedPropertyType(rawType)
      ? { propType: rawType, allowsNull: false }
      : null;
  }
  if (!Array.isArray(rawType)) return null;
  let baseType: SupportedPropertyType | null = null;
  let allowsNull = false;
  for (const entry of rawType) {
    if (typeof entry !== "string") return null;
    if (entry === "null") {
      allowsNull = true;
    } else if (isSupportedPropertyType(entry)) {
      if (baseType !== null && baseType !== entry) return null;
      baseType = entry;
    } else {
      return null;
    }
  }
  return allowsNull && baseType !== null
    ? { propType: baseType, allowsNull: true }
    : null;
}

// Converts one JSON-Schema property object into a Pamu `Question` and typed field spec.
function convertProperty(
  key: string,
  prop: JsonRecord,
  intro: string | undefined,
  required: boolean,
): { question: Question; spec: ElicitationFieldSpec } | null {
  const resolved = resolvePropertyType(prop.type);
  if (!resolved) return null;
  const { propType, allowsNull } = resolved;
  const effectiveRequired = required && !allowsNull;
  const title = readTrimmedString(prop, "title");
  const description = readTrimmedString(prop, "description");
  const sensitive = isRecord(prop._meta) && prop._meta.sensitive === true;

  if (propType === "string") {
    const prompt = formatFieldPrompt(key, title, description, intro, undefined);
    return convertStringProperty(
      key,
      prop,
      prompt,
      sensitive,
      effectiveRequired,
    );
  }
  if (propType === "boolean") {
    const prompt = formatFieldPrompt(key, title, description, intro, undefined);
    return {
      question: {
        id: key,
        prompt,
        options: [
          { id: "true", label: "Yes", description: null },
          { id: "false", label: "No", description: null },
        ],
        multiple: false,
        allowsText: false,
        sensitive: false,
        required: effectiveRequired,
      },
      spec: {
        id: key,
        kind: { type: "boolean" },
        required: effectiveRequired,
      },
    };
  }
  if (propType === "integer" || propType === "number") {
    return convertNumberProperty(
      key,
      prop,
      propType,
      title,
      description,
      intro,
      effectiveRequired,
    );
  }
  if (propType === "array") {
    return convertArrayProperty(
      key,
      prop,
      title,
      description,
      intro,
      effectiveRequired,
    );
  }
  return null;
}

// Parses a JSON Schema object into Pamu `Question[]` and typed field specs, or null if invalid.
export function parseElicitationFormSchema(
  message: string,
  schema: unknown,
): { questions: Question[]; fields: ElicitationFieldSpec[] } | null {
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  const propKeys = Object.keys(schema.properties);
  if (propKeys.length === 0 || propKeys.length > MAX_ELICITATION_QUESTIONS) {
    return null;
  }
  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const orderedKeys = resolveFieldOrder(schema, schema.properties);
  const header = message.trim() || undefined;
  const questions: Question[] = [];
  const fields: ElicitationFieldSpec[] = [];

  for (let idx = 0; idx < orderedKeys.length; idx += 1) {
    const key = orderedKeys[idx];
    if (!key) return null;
    const rawProp = schema.properties[key];
    if (!isRecord(rawProp)) return null;
    const converted = convertProperty(
      key,
      rawProp,
      idx === 0 ? header : undefined,
      requiredSet.has(key),
    );
    if (!converted) return null;
    questions.push(converted.question);
    fields.push(converted.spec);
  }
  return { questions, fields };
}

// Converts one `QuestionAnswer` into its validated MCP content scalar/array value.
function convertAnswerValue(
  kind: ElicitationFieldKind,
  answer: QuestionAnswer,
): string | number | boolean | string[] | null {
  if (kind.type === "string" && answer.type === "text") {
    return answer.text;
  }
  if (kind.type === "singleChoice" && answer.type === "choices") {
    return answer.optionIds.length === 1 ? (answer.optionIds[0] ?? null) : null;
  }
  if (kind.type === "multiChoice" && answer.type === "choices") {
    const deduped = [...new Set(answer.optionIds)];
    if (kind.minItems !== undefined && deduped.length < kind.minItems) {
      return null;
    }
    if (kind.maxItems !== undefined && deduped.length > kind.maxItems) {
      return null;
    }
    return deduped;
  }
  if (kind.type === "boolean" && answer.type === "choices") {
    if (answer.optionIds.length !== 1) return null;
    if (answer.optionIds[0] === "true") return true;
    if (answer.optionIds[0] === "false") return false;
    return null;
  }
  if (kind.type === "integer" && answer.type === "text") {
    const trimmed = answer.text.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) return null;
    if (kind.min !== undefined && parsed < kind.min) return null;
    if (kind.max !== undefined && parsed > kind.max) return null;
    return parsed;
  }
  if (kind.type === "number" && answer.type === "text") {
    const parsed = Number(answer.text.trim());
    if (!Number.isFinite(parsed)) return null;
    if (kind.min !== undefined && parsed < kind.min) return null;
    if (kind.max !== undefined && parsed > kind.max) return null;
    return parsed;
  }
  return null;
}

// Serializes an `InteractionReply` back into an MCP `ElicitationResult` for form mode.
export function buildFormElicitationResult(
  fields: readonly ElicitationFieldSpec[],
  reply: InteractionReply,
): ElicitationResult {
  if (reply.type === "dismiss") {
    return { action: "cancel" };
  }
  if (reply.type !== "answer") {
    return { action: "decline" };
  }
  const content: Record<string, string | number | boolean | string[]> =
    Object.create(null);
  for (const field of fields) {
    const answer = Object.hasOwn(reply.answers, field.id)
      ? reply.answers[field.id]
      : undefined;
    const isEmpty =
      !answer ||
      (answer.type === "text" && answer.text.trim().length === 0) ||
      (answer.type === "choices" && answer.optionIds.length === 0);
    if (isEmpty) {
      if (!field.required) continue;
      return { action: "decline" };
    }
    const value = convertAnswerValue(field.kind, answer);
    if (value === null) {
      return { action: "decline" };
    }
    content[field.id] = value;
  }
  return { action: "accept", content };
}

// Serializes an `InteractionReply` back into an MCP `ElicitationResult` for URL mode.
function buildUrlElicitationResult(reply: InteractionReply): ElicitationResult {
  if (reply.type === "dismiss") {
    return { action: "cancel" };
  }
  if (reply.type === "choose" && reply.optionId === "accept") {
    return { action: "accept" };
  }
  return { action: "decline" };
}

// Builds an instance-scoped Claude SDK `onElicitation` callback handling both `form` and `url` modes.
export function createOnElicitation(
  ctx: InteractionHostContext,
): OnElicitation {
  return async (
    request: ElicitationRequest,
    { signal },
  ): Promise<ElicitationResult> => {
    const turn = ctx.active;
    if (!turn || turn.stopping || ctx.closing || signal.aborted) {
      return { action: "cancel" };
    }
    if (ctx.requests.size >= MAX_PENDING_INTERACTION_REQUESTS) {
      return { action: "decline" };
    }
    ctx.markStarted(turn);
    const id = randomUUID();

    if (request.mode === "url") {
      const validUrl = validateElicitationUrl(request.url);
      if (!validUrl) {
        return { action: "decline" };
      }
      const serverLabel =
        request.displayName?.trim() || request.serverName?.trim();
      const title =
        request.title?.trim() ||
        (serverLabel
          ? `MCP confirmation (${serverLabel})`
          : "MCP confirmation");
      const message =
        request.message?.trim() || request.description?.trim() || "";
      const detail = message ? `${message}\n${validUrl}` : validUrl;
      const reply = await collectReply(
        ctx,
        {
          id,
          turnId: turn.id,
          kind: "approval",
          title,
          detail,
          url: validUrl,
          redactedFieldCount: 0,
          options: [
            {
              id: "accept",
              label: "Allow",
              description: null,
              kind: "allowOnce",
            },
            {
              id: "decline",
              label: "Decline",
              description: null,
              kind: "denyOnce",
            },
          ],
        },
        signal,
      );
      if (turn.stopping || ctx.closing) return { action: "cancel" };
      return buildUrlElicitationResult(reply);
    }

    const parsed = parseElicitationFormSchema(
      request.message ?? "",
      request.requestedSchema,
    );
    if (!parsed) {
      return { action: "decline" };
    }
    const reply = await collectReply(
      ctx,
      {
        id,
        turnId: turn.id,
        kind: "question",
        questions: parsed.questions,
      },
      signal,
    );
    if (turn.stopping || ctx.closing) return { action: "cancel" };
    return buildFormElicitationResult(parsed.fields, reply);
  };
}
