/**
 * Narrow CLI entry point and facade for bidirectional IPC symmetry and single-source
 * contract verification across Rust (`src-tauri`, `core/`) and TypeScript (`packages/contracts`,
 * `apps/desktop/ui/`, `apps/desktop/test/`).
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_RUST_CAPABILITIES_LITERALS,
  runSingleSourceCapabilityChecks,
} from "./contracts-symmetry/capabilities.mjs";
import {
  checkRustTsCommandSymmetry,
  checkUiAndTestConsumption,
  extractBridgeExportsAndCommands,
  RUST_LIB_REL,
} from "./contracts-symmetry/ipc.mjs";
import { extractRegisteredRustCommands } from "./contracts-symmetry/rust.mjs";

export { extractBridgeExportsAndCommands, extractRegisteredRustCommands };

// Explicit infrastructure allowlists (empty by default; stale entries fail the gate).
export const ALLOWED_HOST_ONLY_COMMANDS = new Set();
export const ALLOWED_INFRA_UNEXPORTED_COMMANDS = new Set();
export const ALLOWED_INFRA_ONLY_EXPORTS = new Set();
export const ALLOWED_UNTESTED_COMMANDS = new Set();

// Runs the complete bidirectional IPC symmetry and single-source contract check suite for `rootDir`.
export function runContractsSymmetryCheck(
  rootDir,
  {
    hostOnlyCommands = ALLOWED_HOST_ONLY_COMMANDS,
    infraUnexportedCommands = ALLOWED_INFRA_UNEXPORTED_COMMANDS,
    infraOnlyExports = ALLOWED_INFRA_ONLY_EXPORTS,
    untestedCommands = ALLOWED_UNTESTED_COMMANDS,
    allowedRustCapabilitiesLiterals = ALLOWED_RUST_CAPABILITIES_LITERALS,
  } = {},
) {
  const violations = [];
  const rustLibPath = path.join(rootDir, RUST_LIB_REL);

  if (!fs.existsSync(rustLibPath)) {
    violations.push({
      rule: "ipc-rust-lib-missing",
      file: RUST_LIB_REL,
      line: 1,
      message: "Host Tauri lib.rs is missing",
    });
    return { violations, stats: { rustCommandCount: 0, bridgeExportCount: 0 } };
  }

  const rustScan = extractRegisteredRustCommands(
    fs.readFileSync(rustLibPath, "utf8"),
  );
  if (rustScan.missingMacro || rustScan.commands.size === 0) {
    violations.push({
      rule: "ipc-rust-handler-missing",
      file: RUST_LIB_REL,
      line: 1,
      message:
        "Could not find any registered commands inside tauri::generate_handler![]",
    });
  }
  for (const dup of rustScan.duplicates) {
    violations.push({
      rule: "ipc-duplicate-rust-command",
      file: RUST_LIB_REL,
      line: dup.line,
      message: `Duplicate Tauri IPC command "${dup.command}" in generate_handler![]`,
    });
  }

  const bridgeScan = extractBridgeExportsAndCommands(rootDir, violations);
  const allowlists = {
    hostOnlyCommands,
    infraUnexportedCommands,
    infraOnlyExports,
    untestedCommands,
  };

  checkRustTsCommandSymmetry(
    rustScan.commands,
    bridgeScan.invokedLocations,
    bridgeScan.unexportedInvocations,
    allowlists,
    violations,
  );
  checkUiAndTestConsumption(
    rootDir,
    rustScan.commands,
    bridgeScan.exportsByName,
    allowlists,
    violations,
  );
  violations.push(
    ...runSingleSourceCapabilityChecks(rootDir, {
      allowedRustCapabilitiesLiterals,
    }),
  );

  return {
    violations,
    stats: {
      rustCommandCount: rustScan.commands.size,
      bridgeExportCount: bridgeScan.exportsByName.size,
    },
  };
}

// CLI entry point: prints violation diagnostics and exits non-zero when any rule fails.
function main() {
  const rootDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const { violations, stats } = runContractsSymmetryCheck(rootDir);

  if (violations.length > 0) {
    console.error(
      `Contract & IPC symmetry check failed with ${violations.length} violation(s):\n`,
    );
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
    }
    process.exit(1);
  }

  console.log(
    `Contract & IPC symmetry checks passed (${stats.rustCommandCount} Rust IPC commands, ${stats.bridgeExportCount} bridge exports, 0 drift).`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  main();
}
