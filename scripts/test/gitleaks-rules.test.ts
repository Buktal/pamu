/**
 * Standalone CLI tests verifying `.gitleaks.toml` custom private-path and host rules.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, useTempDirFactory, writeFixture } from "./support";

const makeTempRoot = useTempDirFactory("pamu-gitleaks-rules-");

describe("gitleaks custom rules", () => {
  test("enforces private-path, local-reference, and host guardrails via .gitleaks.toml", () => {
    const root = makeTempRoot();
    const badUserWin = ["C:", "Users", "RealPerson", "secret"].join("\\");
    const badDrive = ["E:", "MyPrivateVault", "keys"].join("\\");
    const badLocalDir = `see .${"local"}/plans/secret.md`;
    const badTailscale = `https://${["workstation", "tail1234", "ts", "net"].join(".")}/api`;
    const badCgnat = `proxy = ${["100", "64", "12", "34"].join(".")}:8080`;
    writeFixture(
      root,
      "docs/safe.md",
      [
        "C:\\Users\\Alice\\project",
        "/Users/dev/repo",
        "/home/runneradmin/work",
        "D:/repo/example",
        "~/.local/bin/claude",
        "~/.local/share/win.buktal.pamu",
      ].join("\n"),
    );
    writeFixture(root, ".gitignore", `/.${"local"}/\n`);

    const configPath = path.join(REPO_ROOT, ".gitleaks.toml");
    const cleanProc = Bun.spawnSync(
      [
        "gitleaks",
        "dir",
        "--no-banner",
        "--no-color",
        "--config",
        configPath,
        ".",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(cleanProc.exitCode).toBe(0);

    writeFixture(
      root,
      "docs/leaks.md",
      [badUserWin, badDrive, badLocalDir, badTailscale, badCgnat].join("\n"),
    );
    const reportPath = path.join(root, "report.json");
    const leakProc = Bun.spawnSync(
      [
        "gitleaks",
        "dir",
        "--no-banner",
        "--no-color",
        "--config",
        configPath,
        "--report-format",
        "json",
        "--report-path",
        reportPath,
        ".",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(leakProc.exitCode).toBe(1);
    const parsedFindings: unknown = JSON.parse(
      fs.readFileSync(reportPath, "utf8"),
    );
    if (!Array.isArray(parsedFindings)) {
      throw new Error("Expected gitleaks JSON report to be an array");
    }
    const ruleIds = new Set(
      parsedFindings.flatMap((entry) =>
        typeof entry === "object" &&
        entry !== null &&
        "RuleID" in entry &&
        typeof entry.RuleID === "string"
          ? [entry.RuleID]
          : [],
      ),
    );
    expect(ruleIds.has("pamu-private-user-home-path")).toBe(true);
    expect(ruleIds.has("pamu-private-drive-path")).toBe(true);
    expect(ruleIds.has("pamu-local-reference-path")).toBe(true);
    expect(ruleIds.has("pamu-private-host-or-cgnat")).toBe(true);
  }, 15_000);
});
