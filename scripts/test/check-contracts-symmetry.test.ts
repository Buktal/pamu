/**
 * Unit tests for `scripts/check-contracts-symmetry.mjs` and `scripts/contracts-symmetry/`,
 * verifying live workspace symmetry plus negative/allowlist fixtures for IPC commands,
 * UI/test consumption, and single-source drift.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runContractsSymmetryCheck } from "../check-contracts-symmetry.mjs";

const tempDirs: string[] = [];

// Creates a temporary workspace root cleaned up automatically after each test.
function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pamu-contracts-sym-"));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 file inside `rootDir`, creating parent directories as needed.
function writeFixture(rootDir: string, relPath: string, content: string): void {
  const full = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

// Populates a minimal valid workspace fixture that passes every symmetry and single-source rule.
function scaffoldMinimalValidRepo(rootDir: string): void {
  writeFixture(
    rootDir,
    "apps/desktop/src-tauri/src/lib.rs",
    `
fn run() {
    let _ = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        commands::runtime::agent_ping,
        commands::shell::shell_info,
    ]);
}
`,
  );

  writeFixture(
    rootDir,
    "apps/desktop/ui/agent/client.ts",
    `
import { invokeCommand } from "./bridge";
export const pingRuntime = () => invokeCommand<string>("agent_ping");
const invokeShellInfo = () => invokeCommand<string>("shell_info");
export function readShellInfo() {
  return invokeShellInfo();
}
`,
  );

  writeFixture(
    rootDir,
    "apps/desktop/ui/features/home/HomeView.tsx",
    `
import { pingRuntime, readShellInfo } from "@/agent/client";
export async function loadHome() {
  return [await pingRuntime(), await readShellInfo()];
}
`,
  );

  writeFixture(
    rootDir,
    "apps/desktop/test/agent/client.test.ts",
    `
import { pingRuntime } from "@/agent/client";
export async function runTest() {
  await pingRuntime();
  return "shell_info";
}
`,
  );

  writeFixture(
    rootDir,
    "core/provider-api/src/instances/mod.rs",
    `
const MIB: u64 = 1024 * 1024;
impl ProviderDriverKind {
    pub const fn default_accent_color(self) -> ProviderAccentColor {
        match self {
            Self::Claude => ProviderAccentColor::Orange,
            Self::Acp => ProviderAccentColor::Slate,
        }
    }
}
const CLAUDE_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    max_inline_attachment_bytes: Some(10 * MIB),
    dynamic_capabilities: false,
};
const ACP_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    max_inline_attachment_bytes: None,
    dynamic_capabilities: true,
};
impl ProviderDriverKind {
    pub const fn baseline_capabilities(self) -> ProviderCapabilities {
        match self {
            Self::Claude => CLAUDE_BASELINE_CAPABILITIES,
            Self::Acp => ACP_BASELINE_CAPABILITIES,
        }
    }
}
`,
  );

  writeFixture(
    rootDir,
    "packages/contracts/constants.ts",
    `
export const DEFAULT_DRIVER_ACCENT_COLOR = {
  claude: "orange",
  acp: "slate",
};
export const DEFAULT_DRIVER_CAPABILITIES = {
  claude: {
    textStreaming: true,
    maxInlineAttachmentBytes: 10485760,
    dynamicCapabilities: false,
  },
  acp: {
    textStreaming: true,
    maxInlineAttachmentBytes: null,
    dynamicCapabilities: true,
  },
};
`,
  );

  writeFixture(
    rootDir,
    "apps/desktop/ui/lib/providerDrivers.ts",
    `
import {
  DEFAULT_DRIVER_ACCENT_COLOR,
  DEFAULT_DRIVER_CAPABILITIES,
} from "@pamu/contracts";
export { DEFAULT_DRIVER_ACCENT_COLOR, DEFAULT_DRIVER_CAPABILITIES };
`,
  );

  writeFixture(
    rootDir,
    "core/adapters/acp/src/flavor.rs",
    `
fn negotiate() -> ProviderCapabilities {
    ProviderCapabilities { text_streaming: true }
}
`,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-contracts-symmetry.mjs", () => {
  test("passes cleanly against the live Pamu workspace with zero violations", () => {
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const { violations, stats } = runContractsSymmetryCheck(repoRoot);
    expect(violations).toEqual([]);
    expect(stats.rustCommandCount).toBeGreaterThanOrEqual(150);
    expect(stats.bridgeExportCount).toBeGreaterThanOrEqual(150);
  });

  test("passes on a minimal valid synthetic workspace", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    const { violations, stats } = runContractsSymmetryCheck(root);
    expect(violations).toEqual([]);
    expect(stats.rustCommandCount).toBe(2);
    expect(stats.bridgeExportCount).toBe(2);
  });

  test("catches missing frontend wrapper, unregistered frontend command, and unexported helper invocations", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    writeFixture(
      root,
      "apps/desktop/src-tauri/src/lib.rs",
      `
fn run() {
    let _ = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        commands::runtime::agent_ping,
        commands::shell::shell_info,
        commands::shell::shell_orphan_rust,
        commands::shell::shell_unexported,
    ]);
}
`,
    );
    writeFixture(
      root,
      "apps/desktop/ui/agent/extra.ts",
      `
import { invokeCommand } from "./bridge";
export const callGhost = () => invokeCommand("ghost_command");
const deadHelper = () => invokeCommand("shell_unexported");
void deadHelper;
`,
    );

    const { violations } = runContractsSymmetryCheck(root);
    const rules = violations.map((v) => v.rule);
    expect(rules).toContain("ipc-missing-frontend-wrapper");
    expect(rules).toContain("ipc-unregistered-command");
    expect(rules).toContain("ipc-unexported-wrapper");
    expect(rules).toContain("ipc-unused-frontend-export");

    // Allowlisting host-only command permits it, while stale allowlist entries fail immediately.
    const allowed = runContractsSymmetryCheck(root, {
      hostOnlyCommands: new Set(["shell_orphan_rust", "stale_unused_entry"]),
    });
    expect(
      allowed.violations.some(
        (v) =>
          v.rule === "ipc-missing-frontend-wrapper" &&
          v.message.includes("shell_orphan_rust"),
      ),
    ).toBe(false);
    expect(
      allowed.violations.some(
        (v) =>
          v.rule === "stale-ipc-allowlist" &&
          v.message.includes("stale_unused_entry"),
      ),
    ).toBe(true);
  });

  test("catches unconsumed frontend export (including pure re-export) and untested commands", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    // Replace UI consumer with a pure re-export (not consumption) and remove test references.
    writeFixture(
      root,
      "apps/desktop/ui/features/home/HomeView.tsx",
      `
import { pingRuntime } from "@/agent/client";
export { readShellInfo } from "@/agent/client";
export const runHome = () => pingRuntime();
`,
    );
    writeFixture(
      root,
      "apps/desktop/test/agent/client.test.ts",
      `
import type { pingRuntime } from "@/agent/client";
export type Placeholder = typeof pingRuntime;
`,
    );

    const { violations } = runContractsSymmetryCheck(root);
    expect(
      violations.some(
        (v) =>
          v.rule === "ipc-unused-frontend-export" &&
          v.message.includes("readShellInfo"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule === "ipc-untested-command" && v.message.includes("agent_ping"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule === "ipc-untested-command" && v.message.includes("shell_info"),
      ),
    ).toBe(true);

    // Explicit infra-only allowlist suppresses the unused export violation without hiding test gaps.
    const withAllowlist = runContractsSymmetryCheck(root, {
      infraOnlyExports: new Set(["readShellInfo"]),
    });
    expect(
      withAllowlist.violations.some(
        (v) => v.rule === "ipc-unused-frontend-export",
      ),
    ).toBe(false);
  });

  test("catches contract parity drift and hand-written capability or accent literals in UI and Rust", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);

    // 1. Drift generated constants.ts accent color & capability value from Rust single source.
    writeFixture(
      root,
      "packages/contracts/constants.ts",
      `
export const DEFAULT_DRIVER_ACCENT_COLOR = {
  claude: "blue",
  acp: "slate",
};
export const DEFAULT_DRIVER_CAPABILITIES = {
  claude: {
    textStreaming: false,
    maxInlineAttachmentBytes: 10485760,
    dynamicCapabilities: false,
  },
  acp: {
    textStreaming: true,
    maxInlineAttachmentBytes: null,
    dynamicCapabilities: true,
  },
};
`,
    );

    // 2. Add hand-written UI capability and accent maps (plus a metadata object that must NOT trip).
    writeFixture(
      root,
      "apps/desktop/ui/features/providers/drift.ts",
      `
export const BAD_CAPS = {
  textStreaming: true,
  toolProgress: true,
  hotSwitchModel: false,
};
export const BAD_ACCENTS = {
  claude: "orange",
  codex: "emerald",
  antigravity: "blue",
};
export const OK_META = {
  textStreaming: { labelKey: "cap.text", acpDynamic: false },
  toolProgress: { labelKey: "cap.tool", acpDynamic: false },
  hotSwitchModel: { labelKey: "cap.model", acpDynamic: false },
};
`,
    );

    // 3. Add unauthorized Rust ProviderCapabilities literal & hardcoded ProviderAccentColor variant.
    writeFixture(
      root,
      "core/adapters/claude/src/lib.rs",
      `
pub fn bad_caps() -> ProviderCapabilities {
    ProviderCapabilities { text_streaming: true }
}
pub fn bad_accent() -> ProviderAccentColor {
    ProviderAccentColor::Orange
}
`,
    );

    const { violations } = runContractsSymmetryCheck(root);
    const rules = violations.map((v) => v.rule);
    expect(rules).toContain("single-source-accent-parity");
    expect(rules).toContain("single-source-capability-parity");
    expect(rules).toContain("single-source-capabilities");
    expect(rules).toContain("single-source-accent-colors");
    expect(rules).toContain("single-source-rust-capabilities");
    expect(rules).toContain("single-source-rust-accent-color");
    // Ensure OK_META did NOT cause a second single-source-capabilities violation.
    expect(
      violations.filter((v) => v.rule === "single-source-capabilities"),
    ).toHaveLength(1);
  });

  test("rejects stale Rust dynamic-capabilities allowlist entries", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    writeFixture(
      root,
      "core/adapters/acp/src/flavor.rs",
      `
pub fn delegated() -> ProviderCapabilities {
    ProviderDriverKind::Acp.baseline_capabilities()
}
`,
    );
    const { violations } = runContractsSymmetryCheck(root);
    expect(
      violations.some((v) => v.rule === "stale-rust-capabilities-allowlist"),
    ).toBe(true);
  });

  test("still catches Rust drift after char quote literals and raw strings", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    writeFixture(
      root,
      "core/adapters/antigravity/src/auth.rs",
      `
pub fn trim_quotes(raw: &str) -> &str {
    let raw_example = r#"quoted "text" inside raw string"#;
    let _ = raw_example;
    raw.trim_matches('"')
}
pub fn sneaky_caps() -> ProviderCapabilities {
    ProviderCapabilities { text_streaming: true }
}
pub fn sneaky_accent() -> ProviderAccentColor {
    ProviderAccentColor::Blue
}
`,
    );
    const { violations } = runContractsSymmetryCheck(root);
    const rules = violations.map((v) => v.rule);
    expect(rules).toContain("single-source-rust-capabilities");
    expect(rules).toContain("single-source-rust-accent-color");
  });

  test("rejects stray invokeCommand/Tauri core imports outside ui/agent and ignores test support or describe titles", () => {
    const root = makeTempRoot();
    scaffoldMinimalValidRepo(root);
    writeFixture(
      root,
      "apps/desktop/ui/features/home/HomeView.tsx",
      `
import { invoke } from "@tauri-apps/api/core";
import { invokeCommand } from "@/agent/bridge";
import { pingRuntime, readShellInfo } from "@/agent/client";
export async function loadHome() {
  void invoke("agent_ping");
  void invokeCommand("agent_ping");
  return [await pingRuntime(), await readShellInfo()];
}
`,
    );
    // Replace real test with support helper + describe title + unrelated local variable (none count as coverage).
    writeFixture(
      root,
      "apps/desktop/test/support/harness.ts",
      `
export const STUB_COMMANDS = ["agent_ping", "shell_info"];
`,
    );
    writeFixture(
      root,
      "apps/desktop/test/agent/client.test.ts",
      `
import { describe, test } from "bun:test";
describe("agent_ping", () => {
  test("shell_info", () => {
    const pingRuntime = 1;
    void pingRuntime;
  });
});
`,
    );

    const { violations } = runContractsSymmetryCheck(root);
    const stray = violations.filter((v) => v.rule === "ipc-stray-invocation");
    expect(stray).toHaveLength(2);
    expect(
      violations.some(
        (v) =>
          v.rule === "ipc-untested-command" && v.message.includes("agent_ping"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule === "ipc-untested-command" && v.message.includes("shell_info"),
      ),
    ).toBe(true);
  });
});
