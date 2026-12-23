/**
 * Runtime IPC coverage gate backed by `desktop:test`'s `--coverage` lcov output.
 * Parses generated Tauri command wrappers and event listeners via `oxc-parser` AST
 * and verifies every command wrapper in `packages/contracts/bindings.ts` and every
 * host event listener in `apps/desktop/ui/agent/bridge.ts` executes at least once.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  type CallExpression,
  type Expression,
  type ObjectExpression,
  type Program,
  parseSync,
  Visitor,
} from "oxc-parser";

export interface GeneratedCommand {
  tsName: string;
  rustName: string;
  bodyLine: number;
}

export interface GeneratedEvent {
  tsName: string;
  eventName: string;
}

export interface IpcCoverageViolation {
  rule: string;
  message: string;
}

export interface IpcCoverageReport {
  violations: IpcCoverageViolation[];
  total: number;
  covered: number;
  uncovered: GeneratedCommand[];
  totalEvents: number;
  coveredEvents: number;
}

const BINDINGS_REL = "packages/contracts/bindings.ts";
const BRIDGE_REL = "apps/desktop/ui/agent/bridge.ts";
const DEFAULT_LCOV_REL = "apps/desktop/.cache/coverage/lcov.info";
const DEFAULT_LCOV_BASE = "apps/desktop";

// Computes 0-based UTF-16 offsets for the start of every line in `source`.
function computeLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

// Converts a UTF-16 character offset to a 1-indexed line number via binary search.
function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo + 1;
}

// Parses a TypeScript module with `oxc-parser` and fails closed on syntax errors.
function parseTsProgram(fileName: string, source: string): Program {
  const parsed = parseSync(fileName, source);
  if (parsed.errors.length > 0) {
    throw new Error(
      `Failed to parse ${fileName}: ${parsed.errors[0]?.message ?? "unknown syntax error"}`,
    );
  }
  return parsed.program;
}

// Unwraps TypeScript assertion and parenthesized wrappers around an expression.
function unwrapExpression(expr: Expression): Expression {
  let current = expr;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

// Finds an exported `const <exportName> = { ... }` object expression at top level.
function findExportedObject(
  program: Program,
  exportName: string,
): ObjectExpression | null {
  for (const stmt of program.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const decl = stmt.declaration;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const item of decl.declarations) {
      if (item.id.type !== "Identifier" || item.id.name !== exportName) {
        continue;
      }
      if (!item.init) continue;
      const init = unwrapExpression(item.init);
      if (init.type === "ObjectExpression") {
        return init;
      }
    }
  }
  return null;
}

// Reads a static property key name from an object property key node.
function readPropertyKeyName(
  key: Expression | { type: string; name?: string; value?: unknown },
): string | null {
  if (
    key.type === "Identifier" &&
    "name" in key &&
    typeof key.name === "string"
  ) {
    return key.name;
  }
  if (
    key.type === "Literal" &&
    "value" in key &&
    typeof key.value === "string"
  ) {
    return key.value;
  }
  return null;
}

// Extracts the first string literal argument from a call expression, if present.
function readFirstStringArg(call: CallExpression): string | null {
  const first = call.arguments[0];
  if (
    first &&
    first.type === "Literal" &&
    typeof first.value === "string" &&
    first.value.length > 0
  ) {
    return first.value;
  }
  return null;
}

// Finds the first `__TAURI_INVOKE(...)` call nested anywhere inside an expression or block.
function findTauriInvokeCall(node: unknown): CallExpression | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findTauriInvokeCall(item);
      if (found) return found;
    }
    return null;
  }
  const candidate = node as { type?: unknown; callee?: unknown };
  if (
    candidate.type === "CallExpression" &&
    candidate.callee &&
    typeof candidate.callee === "object" &&
    (candidate.callee as { type?: unknown; name?: unknown }).type ===
      "Identifier" &&
    (candidate.callee as { name?: unknown }).name === "__TAURI_INVOKE"
  ) {
    return node as CallExpression;
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") {
      const found = findTauriInvokeCall(value);
      if (found) return found;
    }
  }
  return null;
}

// Counts total `__TAURI_INVOKE(...)` call expressions in a parsed program.
function countTauriInvokeCalls(program: Program): number {
  let count = 0;
  new Visitor({
    CallExpression(node) {
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "__TAURI_INVOKE"
      ) {
        count += 1;
      }
    },
  }).visit(program);
  return count;
}

// Extracts every generated command wrapper `{ tsName, rustName, bodyLine }` from `bindings.ts`.
export function extractGeneratedCommands(
  bindingsSource: string,
): GeneratedCommand[] {
  const program = parseTsProgram(BINDINGS_REL, bindingsSource);
  const obj = findExportedObject(program, "commands");
  if (!obj) return [];

  const lineStarts = computeLineStarts(bindingsSource);
  const commands: GeneratedCommand[] = [];
  for (const prop of obj.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const tsName = readPropertyKeyName(prop.key);
    if (!tsName) continue;
    const invokeCall = findTauriInvokeCall(prop.value);
    if (!invokeCall) continue;
    const rustName = readFirstStringArg(invokeCall);
    if (!rustName) continue;
    commands.push({
      tsName,
      rustName,
      bodyLine: offsetToLine(lineStarts, invokeCall.start),
    });
  }
  return commands;
}

// Extracts every generated backend push event `{ tsName, eventName }` from `bindings.ts`.
export function extractGeneratedEvents(
  bindingsSource: string,
): GeneratedEvent[] {
  const program = parseTsProgram(BINDINGS_REL, bindingsSource);
  const obj = findExportedObject(program, "events");
  if (!obj) return [];

  const events: GeneratedEvent[] = [];
  for (const prop of obj.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const tsName = readPropertyKeyName(prop.key);
    if (!tsName) continue;
    const value = unwrapExpression(prop.value);
    if (
      value.type !== "CallExpression" ||
      value.callee.type !== "Identifier" ||
      value.callee.name !== "makeEvent"
    ) {
      continue;
    }
    const eventName = readFirstStringArg(value);
    if (eventName) {
      events.push({ tsName, eventName });
    }
  }
  return events;
}

// Extracts executable `listenGeneratedEvent(ipcEvents.<tsName>, ...)` line numbers from `bridge.ts`.
export function extractBridgeEventLines(
  bridgeSource: string,
): Map<string, number> {
  const program = parseTsProgram(BRIDGE_REL, bridgeSource);
  const lineStarts = computeLineStarts(bridgeSource);
  const lineByTsName = new Map<string, number>();

  new Visitor({
    CallExpression(node) {
      if (
        node.callee.type !== "Identifier" ||
        node.callee.name !== "listenGeneratedEvent"
      ) {
        return;
      }
      const firstArg = node.arguments[0];
      if (
        firstArg?.type !== "MemberExpression" ||
        firstArg.computed ||
        firstArg.object.type !== "Identifier" ||
        firstArg.object.name !== "ipcEvents" ||
        firstArg.property.type !== "Identifier"
      ) {
        return;
      }
      lineByTsName.set(
        firstArg.property.name,
        offsetToLine(lineStarts, node.start),
      );
    },
  }).visit(program);

  return lineByTsName;
}

// Parses and sums lcov `DA:<line>,<hits>` counts across all matching sections for one POSIX path.
export function parseFileLineHits(
  lcovText: string,
  relPosixPath: string,
  lcovBaseDir = "",
): Map<number, number> | null {
  const target = path.posix.normalize(relPosixPath);
  const resolvedTarget = path.posix.resolve("/__root", target);
  const hitsByLine = new Map<number, number>();
  let matchedSections = 0;

  for (const section of lcovText.split("end_of_record")) {
    const match = section.match(/^SF:(.+?)\r?$/m);
    if (!match) continue;
    const sfPosix = path.posix.normalize(
      (match[1] ?? "").replaceAll("\\", "/"),
    );
    const matches =
      sfPosix === target ||
      sfPosix.endsWith(`/${target}`) ||
      (Boolean(lcovBaseDir) &&
        path.posix.resolve("/__root", lcovBaseDir, sfPosix) === resolvedTarget);
    if (!matches) continue;

    matchedSections += 1;
    for (const da of section.matchAll(/^DA:(\d+),(\d+)/gm)) {
      const line = Number(da[1]);
      const hits = Number(da[2]);
      hitsByLine.set(line, (hitsByLine.get(line) ?? 0) + hits);
    }
  }

  return matchedSections > 0 ? hitsByLine : null;
}

// Evaluates event listener wiring and lcov hits for all generated backend push events.
function evaluateEventCoverage(
  events: GeneratedEvent[],
  lcovText: string,
  bridgeSource: string,
  lcovBaseDir: string,
  violations: IpcCoverageViolation[],
): number {
  if (events.length === 0) return 0;
  if (!bridgeSource.trim()) {
    violations.push({
      rule: "ipc-coverage-missing-bridge-source",
      message: `${BINDINGS_REL} defines ${events.length} generated event(s) but ${BRIDGE_REL} source was empty`,
    });
    return 0;
  }

  const bridgeLines = extractBridgeEventLines(bridgeSource);
  const bridgeHits = parseFileLineHits(lcovText, BRIDGE_REL, lcovBaseDir);
  if (!bridgeHits) {
    violations.push({
      rule: "ipc-coverage-missing-bridge-lcov",
      message: `lcov output does not contain a record for ${BRIDGE_REL}`,
    });
    return 0;
  }

  let coveredEvents = 0;
  for (const ev of events) {
    const line = bridgeLines.get(ev.tsName);
    if (!line) {
      violations.push({
        rule: "ipc-coverage-unwired-event",
        message: `Generated event events.${ev.tsName} ("${ev.eventName}") is not wired in ${BRIDGE_REL}`,
      });
      continue;
    }
    if ((bridgeHits.get(line) ?? 0) > 0) {
      coveredEvents += 1;
    } else {
      violations.push({
        rule: "ipc-coverage-uncalled-event",
        message: `Generated event listener events.${ev.tsName} ("${ev.eventName}") at ${BRIDGE_REL}:${line} was never executed (0 hits)`,
      });
    }
  }
  return coveredEvents;
}

// Evaluates lcov line-hit data against all generated command wrappers and event listeners.
export function checkIpcWrapperCoverage(
  bindingsSource: string,
  lcovText: string,
  bridgeSource = "",
  lcovBaseDir = "",
): IpcCoverageReport {
  const violations: IpcCoverageViolation[] = [];
  const bindingsProgram = parseTsProgram(BINDINGS_REL, bindingsSource);
  const commands = extractGeneratedCommands(bindingsSource);
  const events = extractGeneratedEvents(bindingsSource);
  const rawInvokeCount = countTauriInvokeCalls(bindingsProgram);

  if (commands.length === 0) {
    violations.push({
      rule: "ipc-coverage-no-commands",
      message: `No generated command wrappers found in ${BINDINGS_REL}`,
    });
    return {
      violations,
      total: 0,
      covered: 0,
      uncovered: [],
      totalEvents: events.length,
      coveredEvents: 0,
    };
  }
  if (rawInvokeCount !== commands.length) {
    violations.push({
      rule: "ipc-coverage-parse-mismatch",
      message: `Found ${rawInvokeCount} __TAURI_INVOKE call(s) in ${BINDINGS_REL} but extracted ${commands.length} command wrapper(s)`,
    });
  }

  const bindingsHits = parseFileLineHits(lcovText, BINDINGS_REL, lcovBaseDir);
  if (!bindingsHits) {
    violations.push({
      rule: "ipc-coverage-missing-lcov-record",
      message: `lcov output does not contain a record for ${BINDINGS_REL}`,
    });
    return {
      violations,
      total: commands.length,
      covered: 0,
      uncovered: commands,
      totalEvents: events.length,
      coveredEvents: 0,
    };
  }

  let covered = 0;
  const uncovered: GeneratedCommand[] = [];
  for (const cmd of commands) {
    if ((bindingsHits.get(cmd.bodyLine) ?? 0) > 0) {
      covered += 1;
    } else {
      uncovered.push(cmd);
      violations.push({
        rule: "ipc-coverage-uncalled-command",
        message: `Generated IPC wrapper commands.${cmd.tsName} ("${cmd.rustName}") at ${BINDINGS_REL}:${cmd.bodyLine} was never executed (0 hits)`,
      });
    }
  }

  const coveredEvents = evaluateEventCoverage(
    events,
    lcovText,
    bridgeSource,
    lcovBaseDir,
    violations,
  );

  return {
    violations,
    total: commands.length,
    covered,
    uncovered,
    totalEvents: events.length,
    coveredEvents,
  };
}

function main(): void {
  const rootDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const args = process.argv.slice(2);
  const lcovFlagIndex = args.indexOf("--lcov");
  const lcovRel =
    lcovFlagIndex >= 0 && args[lcovFlagIndex + 1]
      ? (args[lcovFlagIndex + 1] ?? DEFAULT_LCOV_REL)
      : DEFAULT_LCOV_REL;
  const baseFlagIndex = args.indexOf("--base");
  const lcovBaseDir =
    baseFlagIndex >= 0 && args[baseFlagIndex + 1] !== undefined
      ? (args[baseFlagIndex + 1] ?? "")
      : DEFAULT_LCOV_BASE;
  const lcovPath = path.resolve(rootDir, lcovRel);
  if (!fs.existsSync(lcovPath)) {
    console.error(
      `IPC coverage check failed: missing lcov file ${lcovRel}. Run \`moon run desktop:test\` first.`,
    );
    process.exitCode = 1;
    return;
  }

  const lcovText = fs.readFileSync(lcovPath, "utf8");
  const bindingsSource = fs.readFileSync(
    path.join(rootDir, BINDINGS_REL),
    "utf8",
  );
  const bridgeSource = fs.readFileSync(path.join(rootDir, BRIDGE_REL), "utf8");
  const report = checkIpcWrapperCoverage(
    bindingsSource,
    lcovText,
    bridgeSource,
    lcovBaseDir,
  );

  if (report.violations.length > 0) {
    console.error(
      `IPC coverage check failed (${report.covered}/${report.total} commands, ${report.coveredEvents}/${report.totalEvents} events executed):`,
    );
    for (const v of report.violations) {
      console.error(`- [${v.rule}] ${v.message}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `IPC coverage check passed (${report.covered}/${report.total} generated command wrappers and ${report.coveredEvents}/${report.totalEvents} generated event listeners executed).`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main();
}
