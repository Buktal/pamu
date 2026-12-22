/**
 * Runtime IPC coverage gate backed by `bun test --coverage` lcov output.
 * Verifies that every non-exempt generated Tauri command wrapper in
 * `packages/contracts/bindings.ts` executes at least once during the desktop test suite.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const BINDINGS_REL = "packages/contracts/bindings.ts";

// Explicit exempt command allowlist (empty by default; stale entries fail the gate).
export const EXEMPT_IPC_COMMANDS = new Set();

// Extracts every generated command wrapper `{ tsName, rustName, bodyLine }` from `bindings.ts`.
export function extractGeneratedCommands(bindingsSource) {
  const lines = bindingsSource.split(/\r?\n/);
  const commands = [];
  let inCommands = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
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
      tsName: tsMatch[1],
      rustName: invokeMatch[1],
      bodyLine: i + 1,
    });
  }

  return commands;
}

// Parses lcov `DA:<line>,<hits>` execution counts for `packages/contracts/bindings.ts`.
export function parseBindingsLineHits(lcovText) {
  const sections = lcovText.split("end_of_record");
  const bindingsSection = sections.find((section) =>
    /^SF:.*packages[\\/]contracts[\\/]bindings\.ts\r?$/m.test(section),
  );
  if (!bindingsSection) {
    return null;
  }

  const hitsByLine = new Map();
  for (const match of bindingsSection.matchAll(/^DA:(\d+),(\d+)/gm)) {
    const line = Number(match[1]);
    const hits = Number(match[2]);
    hitsByLine.set(line, (hitsByLine.get(line) ?? 0) + hits);
  }
  return hitsByLine;
}

// Evaluates lcov line-hit data against all generated command wrappers in `bindings.ts`.
export function checkIpcWrapperCoverage(
  bindingsSource,
  lcovText,
  exemptCommands = EXEMPT_IPC_COMMANDS,
) {
  const violations = [];
  const commands = extractGeneratedCommands(bindingsSource);
  if (commands.length === 0) {
    violations.push({
      rule: "ipc-coverage-no-commands",
      message: `No generated command wrappers found in ${BINDINGS_REL}`,
    });
    return { violations, total: 0, covered: 0, uncovered: [] };
  }

  const knownNames = new Set(commands.map((cmd) => cmd.rustName));
  for (const exempt of exemptCommands) {
    if (!knownNames.has(exempt)) {
      violations.push({
        rule: "ipc-coverage-stale-exemption",
        message: `Exempt command "${exempt}" is not present in ${BINDINGS_REL}`,
      });
    }
  }

  const hitsByLine = parseBindingsLineHits(lcovText);
  if (!hitsByLine) {
    violations.push({
      rule: "ipc-coverage-missing-lcov-record",
      message: `lcov output does not contain a record for ${BINDINGS_REL}`,
    });
    return {
      violations,
      total: commands.length,
      covered: 0,
      uncovered: commands,
    };
  }

  let covered = 0;
  const uncovered = [];
  for (const cmd of commands) {
    if (exemptCommands.has(cmd.rustName)) {
      covered += 1;
      continue;
    }
    const hits = hitsByLine.get(cmd.bodyLine) ?? 0;
    if (hits > 0) {
      covered += 1;
    } else {
      uncovered.push(cmd);
      violations.push({
        rule: "ipc-coverage-uncalled-command",
        message: `Generated IPC wrapper commands.${cmd.tsName} ("${cmd.rustName}") at ${BINDINGS_REL}:${cmd.bodyLine} was never executed (0 hits)`,
      });
    }
  }

  return { violations, total: commands.length, covered, uncovered };
}

// Runs `bun test --coverage` into a temporary directory and returns the resulting `lcov.info` text.
function collectDesktopLcov(rootDir) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pamu-ipc-lcov-"));
  const bunArgs = [
    "test",
    "--coverage",
    "--coverage-reporter=lcov",
    `--coverage-dir=${tempDir}`,
    "apps/desktop/test",
  ];
  const [command, args] = process.versions.bun
    ? [process.execPath, bunArgs]
    : process.platform === "win32"
      ? ["cmd.exe", ["/d", "/c", "bun", ...bunArgs]]
      : ["bun", bunArgs];
  try {
    const result = spawnSync(command, args, {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.stderr.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      throw new Error(
        `bun test --coverage exited with status ${result.status}`,
      );
    }
    return fs.readFileSync(path.join(tempDir, "lcov.info"), "utf8");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function main() {
  const rootDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const args = process.argv.slice(2);
  const lcovFlagIndex = args.indexOf("--lcov");
  const lcovText =
    lcovFlagIndex >= 0 && args[lcovFlagIndex + 1]
      ? fs.readFileSync(path.resolve(rootDir, args[lcovFlagIndex + 1]), "utf8")
      : collectDesktopLcov(rootDir);

  const bindingsSource = fs.readFileSync(
    path.join(rootDir, BINDINGS_REL),
    "utf8",
  );
  const report = checkIpcWrapperCoverage(bindingsSource, lcovText);

  if (report.violations.length > 0) {
    console.error(
      `IPC coverage check failed (${report.covered}/${report.total} commands executed):`,
    );
    for (const v of report.violations) {
      console.error(`- [${v.rule}] ${v.message}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `IPC coverage check passed (${report.covered}/${report.total} generated command wrappers executed).`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main();
}
