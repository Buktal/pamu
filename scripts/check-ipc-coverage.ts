/**
 * Runtime IPC coverage gate backed by `desktop:test`'s `--coverage` lcov output.
 * Verifies that every generated Tauri command wrapper in `packages/contracts/bindings.ts`
 * and every generated host event listener in `apps/desktop/ui/agent/bridge.ts` executes
 * at least once during the desktop test suite (zero duplicate test runs).
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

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

// Extracts every generated command wrapper `{ tsName, rustName, bodyLine }` from `bindings.ts`.
export function extractGeneratedCommands(
  bindingsSource: string,
): GeneratedCommand[] {
  const lines = bindingsSource.split(/\r?\n/);
  const commands: GeneratedCommand[] = [];
  let inCommands = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("export const commands = {")) {
      inCommands = true;
      continue;
    }
    if (inCommands && line.startsWith("};")) {
      break;
    }
    if (!inCommands) continue;

    const invokeMatch = line.match(
      /^\t\ttypedError<.*__TAURI_INVOKE\("([^"]+)"/,
    );
    if (!invokeMatch) continue;
    const prevLine = lines[i - 1] ?? "";
    const tsMatch = prevLine.match(/^\t(\w+):/);
    if (!tsMatch) continue;

    commands.push({
      tsName: tsMatch[1] ?? "",
      rustName: invokeMatch[1] ?? "",
      bodyLine: i + 1,
    });
  }

  return commands;
}

// Extracts every generated backend push event `{ tsName, eventName }` from `bindings.ts`.
export function extractGeneratedEvents(
  bindingsSource: string,
): GeneratedEvent[] {
  const lines = bindingsSource.split(/\r?\n/);
  const events: GeneratedEvent[] = [];
  let inEvents = false;

  for (const line of lines) {
    if (line.startsWith("export const events = {")) {
      inEvents = true;
      continue;
    }
    if (inEvents && line.startsWith("};")) {
      break;
    }
    if (!inEvents) continue;

    const match = line.match(/^\t(\w+):\s*makeEvent<[^>]+>\("([^"]+)"\)/);
    if (match) {
      events.push({ tsName: match[1] ?? "", eventName: match[2] ?? "" });
    }
  }

  return events;
}

// Extracts executable `listenGeneratedEvent(ipcEvents.<tsName>, ...)` line numbers from `bridge.ts`.
export function extractBridgeEventLines(
  bridgeSource: string,
): Map<string, number> {
  const lines = bridgeSource.split(/\r?\n/);
  const lineByTsName = new Map<string, number>();
  for (let i = 0; i < lines.length; i += 1) {
    const match = (lines[i] ?? "").match(
      /listenGeneratedEvent\(\s*ipcEvents\.(\w+)\s*,/,
    );
    if (match) {
      lineByTsName.set(match[1] ?? "", i + 1);
    }
  }
  return lineByTsName;
}

// Parses lcov `DA:<line>,<hits>` execution counts for one POSIX-relative source path.
export function parseFileLineHits(
  lcovText: string,
  relPosixPath: string,
  lcovBaseDir = "",
): Map<number, number> | null {
  const target = path.posix.normalize(relPosixPath);
  const resolvedTarget = path.posix.resolve("/__root", target);
  const section = lcovText.split("end_of_record").find((entry) => {
    const match = entry.match(/^SF:(.+?)\r?$/m);
    if (!match) {
      return false;
    }
    const sfPosix = path.posix.normalize(
      (match[1] ?? "").replaceAll("\\", "/"),
    );
    if (sfPosix === target || sfPosix.endsWith(`/${target}`)) {
      return true;
    }
    return (
      Boolean(lcovBaseDir) &&
      path.posix.resolve("/__root", lcovBaseDir, sfPosix) === resolvedTarget
    );
  });
  if (!section) {
    return null;
  }

  const hitsByLine = new Map<number, number>();
  for (const match of section.matchAll(/^DA:(\d+),(\d+)/gm)) {
    const line = Number(match[1]);
    const hits = Number(match[2]);
    hitsByLine.set(line, (hitsByLine.get(line) ?? 0) + hits);
  }
  return hitsByLine;
}

// Evaluates lcov line-hit data against all generated command wrappers and event listeners.
export function checkIpcWrapperCoverage(
  bindingsSource: string,
  lcovText: string,
  bridgeSource = "",
  lcovBaseDir = "",
): IpcCoverageReport {
  const violations: IpcCoverageViolation[] = [];
  const commands = extractGeneratedCommands(bindingsSource);
  const events = extractGeneratedEvents(bindingsSource);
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

  let coveredEvents = 0;
  if (events.length > 0 && bridgeSource) {
    const bridgeLines = extractBridgeEventLines(bridgeSource);
    const bridgeHits = parseFileLineHits(lcovText, BRIDGE_REL, lcovBaseDir);
    if (!bridgeHits) {
      violations.push({
        rule: "ipc-coverage-missing-bridge-lcov",
        message: `lcov output does not contain a record for ${BRIDGE_REL}`,
      });
    } else {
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
    }
  }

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
