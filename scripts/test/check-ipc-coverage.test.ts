/**
 * Unit tests for the runtime IPC wrapper coverage gate (`scripts/check-ipc-coverage.mjs`).
 */

import { describe, expect, test } from "bun:test";
import {
  checkIpcWrapperCoverage,
  extractGeneratedCommands,
  parseBindingsLineHits,
} from "#scripts/check-ipc-coverage.mjs";

const SAMPLE_BINDINGS = [
  "// Auto-generated",
  "export const commands = {",
  "\t/** Ready */",
  "\tmainWindowReady: (options?: InvokeOptions) =>",
  '\t\ttypedError<null, CommandFailureEnvelope>(__TAURI_INVOKE("main_window_ready", undefined, options)),',
  "\t/** List threads */",
  "\tagentThreads: (options?: InvokeOptions) =>",
  '\t\ttypedError<Thread[], CommandFailureEnvelope>(__TAURI_INVOKE("agent_threads", undefined, options)),',
  "};",
  "",
].join("\n");

const SAMPLE_LCOV = [
  "TN:",
  "SF:packages\\contracts\\bindings.ts",
  "DA:4,1",
  "DA:5,2",
  "DA:7,1",
  "DA:8,3",
  "end_of_record",
].join("\n");

describe("check-ipc-coverage", () => {
  test("extracts generated command wrappers and their body line numbers", () => {
    expect(extractGeneratedCommands(SAMPLE_BINDINGS)).toEqual([
      { tsName: "mainWindowReady", rustName: "main_window_ready", bodyLine: 5 },
      { tsName: "agentThreads", rustName: "agent_threads", bodyLine: 8 },
    ]);
  });

  test("passes when every non-exempt generated command wrapper executes at least once", () => {
    const result = checkIpcWrapperCoverage(SAMPLE_BINDINGS, SAMPLE_LCOV);
    expect(result.violations).toEqual([]);
    expect(result.total).toBe(2);
    expect(result.covered).toBe(2);
  });

  test("fails when a generated wrapper body line has 0 runtime hits even though its declaration line ran", () => {
    const partialLcov = SAMPLE_LCOV.replace("DA:8,3", "DA:8,0");
    const result = checkIpcWrapperCoverage(SAMPLE_BINDINGS, partialLcov);
    expect(result.covered).toBe(1);
    expect(result.uncovered.map((c) => c.rustName)).toEqual(["agent_threads"]);
    expect(result.violations.map((v) => v.rule)).toEqual([
      "ipc-coverage-uncalled-command",
    ]);
  });

  test("respects explicit exemptions and rejects stale exemption entries", () => {
    const partialLcov = SAMPLE_LCOV.replace("DA:8,3", "DA:8,0");
    const exempted = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      partialLcov,
      new Set(["agent_threads"]),
    );
    expect(exempted.violations).toEqual([]);

    const stale = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      SAMPLE_LCOV,
      new Set(["nonexistent_command"]),
    );
    expect(stale.violations.map((v) => v.rule)).toEqual([
      "ipc-coverage-stale-exemption",
    ]);
  });

  test("fails cleanly when bindings have no commands or lcov omits bindings.ts", () => {
    expect(
      checkIpcWrapperCoverage("export const x = 1;\n", SAMPLE_LCOV)
        .violations[0]?.rule,
    ).toBe("ipc-coverage-no-commands");
    expect(
      parseBindingsLineHits("SF:other.ts\nDA:1,1\nend_of_record"),
    ).toBeNull();
    expect(
      checkIpcWrapperCoverage(
        SAMPLE_BINDINGS,
        "SF:other.ts\nDA:1,1\nend_of_record",
      ).violations[0]?.rule,
    ).toBe("ipc-coverage-missing-lcov-record");
  });
});
