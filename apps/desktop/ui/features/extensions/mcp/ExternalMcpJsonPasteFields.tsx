/**
 * JSON paste textarea, parsed server preview, and batch-create outcome helpers
 * extracted from `ExternalMcpFormDialog`.
 */
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  AppTextarea,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { formatByteSize } from "@/lib/format";
import {
  MAX_MCP_JSON_PASTE_BYTES,
  MAX_MCP_JSON_PASTE_SERVERS,
  type McpJsonPasteParseResult,
} from "./mcpJsonPaste";

export type ExternalMcpBatchCreateResult =
  | { status: "busy" }
  | {
      status: "completed";
      createdNames: string[];
      failed: Array<{ name: string; error: string }>;
    };

// Formats a non-success batch-create outcome into a localized inline validation message.
export function formatBatchCreateOutcomeError(
  outcome: ExternalMcpBatchCreateResult,
  t: TFunction,
): string | null {
  if (outcome.status === "busy") {
    return t("extensions.mcp.form.batchBusy");
  }
  if (outcome.failed.length === 0) return null;
  const failedSummary = outcome.failed
    .map((entry) => `${entry.name} (${entry.error})`)
    .join(", ");
  return outcome.createdNames.length > 0
    ? t("extensions.mcp.form.batchPartialFailure", {
        created: outcome.createdNames.length,
        failed: failedSummary,
      })
    : t("extensions.mcp.form.batchCreateFailed", {
        failed: failedSummary,
      });
}

// Formats a `parseMcpJsonSnippet` failure result with explicit bounds interpolation.
export function formatMcpJsonPasteError(
  result: Extract<McpJsonPasteParseResult, { ok: false }>,
  t: TFunction,
): string {
  if (
    result.errorCode === "validationJsonDuplicateHeader" ||
    result.errorCode === "validationJsonInvalidHeaderName"
  ) {
    return t(`extensions.mcp.form.${result.errorCode}`, {
      name: result.serverName ?? "",
      header: result.headerName ?? "",
    });
  }
  if (
    result.errorCode === "validationJsonDuplicateEnv" ||
    result.errorCode === "validationJsonInvalidEnvName"
  ) {
    return t(`extensions.mcp.form.${result.errorCode}`, {
      name: result.serverName ?? "",
      env: result.envName ?? "",
    });
  }
  if (
    result.errorCode === "validationJsonTooManyArgs" ||
    result.errorCode === "validationJsonTooManyEnvVars" ||
    result.errorCode === "validationJsonTooManyHeaders"
  ) {
    return t(`extensions.mcp.form.${result.errorCode}`, {
      name: result.serverName ?? "",
      max: result.maxCount ?? 0,
    });
  }
  if (
    result.errorCode === "validationJsonEntryInvalid" ||
    result.errorCode === "validationJsonDuplicateName"
  ) {
    return t(`extensions.mcp.form.${result.errorCode}`, {
      name: result.serverName ?? "",
    });
  }
  if (result.errorCode === "validationJsonTooLarge") {
    return t("extensions.mcp.form.validationJsonTooLarge", {
      maxSize: formatByteSize(MAX_MCP_JSON_PASTE_BYTES, { standard: "jedec" }),
    });
  }
  if (result.errorCode === "validationJsonTooManyServers") {
    return t("extensions.mcp.form.validationJsonTooManyServers", {
      max: MAX_MCP_JSON_PASTE_SERVERS,
    });
  }
  return t(`extensions.mcp.form.${result.errorCode}`);
}

// Renders the Paste JSON textarea and live borderless recessed preview for batch creation.
export function JsonPasteFields({
  rawJson,
  jsonErrorId,
  disabled = false,
  parsedPreview,
  onChange,
}: {
  rawJson: string;
  jsonErrorId?: string;
  disabled?: boolean;
  parsedPreview: McpJsonPasteParseResult | null;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="mcp-form-json">
          {t("extensions.mcp.form.jsonLabel")}
        </FormFieldLabel>
        <AppTextarea
          id="mcp-form-json"
          data-testid="mcp-form-json"
          disabled={disabled}
          aria-invalid={Boolean(jsonErrorId) || undefined}
          aria-describedby={jsonErrorId}
          rows={10}
          value={rawJson}
          placeholder={t("extensions.mcp.form.jsonPlaceholder")}
          onChange={(event) => onChange(event.target.value)}
          className="min-h-48 max-h-72 resize-y overflow-y-auto font-mono text-sm leading-relaxed"
        />
        <FormFieldDescription>
          {t("extensions.mcp.form.jsonHint")}
        </FormFieldDescription>
      </div>

      {parsedPreview?.ok && (
        <div
          data-testid="mcp-json-preview"
          className="flex flex-col gap-2 rounded-lg bg-surface-recessed px-3 py-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("extensions.mcp.form.jsonPreviewSummary", {
                count: parsedPreview.servers.length,
              })}
            </span>
            {parsedPreview.totalSensitiveFields > 0 && (
              <span className="text-xs text-muted-foreground">
                {t("extensions.mcp.form.jsonSensitiveNotice", {
                  count: parsedPreview.totalSensitiveFields,
                })}
              </span>
            )}
          </div>
          <ul className="m-0 flex max-h-40 list-none flex-col gap-1 overflow-y-auto p-0">
            {parsedPreview.servers.map((entry) => (
              <li
                key={entry.input.name}
                className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
              >
                <span className="truncate font-mono text-foreground">
                  {entry.input.name}
                </span>
                <span className="shrink-0">
                  {t(`extensions.mcp.transportLabel.${entry.transportKind}`)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
