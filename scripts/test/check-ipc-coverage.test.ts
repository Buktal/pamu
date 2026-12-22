/**
 * Unit tests for the runtime IPC wrapper & event coverage gate (`scripts/check-ipc-coverage.mjs`).
 */

import { describe, expect, test } from "bun:test";
import {
  checkIpcWrapperCoverage,
  extractBridgeEventLines,
  extractGeneratedCommands,
  extractGeneratedEvents,
  parseFileLineHits,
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
  "export const events = {",
  '\tpamuMenuAction: makeEvent<MenuAction, MenuAction>("pamu://menu-action"),',
  '\tpamuExitSettling: makeEvent<null, null>("pamu://exit-settling"),',
  "};",
  "",
].join("\n");

const SAMPLE_BRIDGE = [
  "const HOST_EVENT_LISTENERS = {",
  "  [MENU_ACTION_EVENT]: (onPayload) =>",
  "    listenGeneratedEvent(ipcEvents.pamuMenuAction, onPayload),",
  "  [EXIT_SETTLING_EVENT]: (onPayload) =>",
  "    listenGeneratedEvent(ipcEvents.pamuExitSettling, onPayload),",
  "};",
].join("\n");

const SAMPLE_LCOV = [
  "TN:",
  "SF:packages\\contracts\\bindings.ts",
  "DA:4,1",
  "DA:5,2",
  "DA:7,1",
  "DA:8,3",
  "end_of_record",
  "TN:",
  "SF:apps\\desktop\\ui\\agent\\bridge.ts",
  "DA:3,2",
  "DA:5,1",
  "end_of_record",
].join("\n");

describe("check-ipc-coverage", () => {
  test("extracts generated command wrappers, generated events, and bridge listener lines", () => {
    expect(extractGeneratedCommands(SAMPLE_BINDINGS)).toEqual([
      { tsName: "mainWindowReady", rustName: "main_window_ready", bodyLine: 5 },
      { tsName: "agentThreads", rustName: "agent_threads", bodyLine: 8 },
    ]);
    expect(extractGeneratedEvents(SAMPLE_BINDINGS)).toEqual([
      { tsName: "pamuMenuAction", eventName: "pamu://menu-action" },
      { tsName: "pamuExitSettling", eventName: "pamu://exit-settling" },
    ]);
    expect([...extractBridgeEventLines(SAMPLE_BRIDGE).entries()]).toEqual([
      ["pamuMenuAction", 3],
      ["pamuExitSettling", 5],
    ]);
  });

  test("passes when every generated command wrapper and event listener executes at least once", () => {
    const result = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      SAMPLE_LCOV,
      SAMPLE_BRIDGE,
    );
    expect(result.violations).toEqual([]);
    expect(result.total).toBe(2);
    expect(result.covered).toBe(2);
    expect(result.totalEvents).toBe(2);
    expect(result.coveredEvents).toBe(2);
  });

  test("fails when a command wrapper or event listener line has 0 runtime hits or is unwired", () => {
    const missingCmd = SAMPLE_LCOV.replace("DA:8,3", "DA:8,0");
    const cmdResult = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      missingCmd,
      SAMPLE_BRIDGE,
    );
    expect(cmdResult.covered).toBe(1);
    expect(cmdResult.uncovered.map((c) => c.rustName)).toEqual([
      "agent_threads",
    ]);
    expect(cmdResult.violations.map((v) => v.rule)).toEqual([
      "ipc-coverage-uncalled-command",
    ]);

    const missingEvent = SAMPLE_LCOV.replace("DA:5,1", "DA:5,0");
    const evResult = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      missingEvent,
      SAMPLE_BRIDGE,
    );
    expect(evResult.coveredEvents).toBe(1);
    expect(evResult.violations.map((v) => v.rule)).toEqual([
      "ipc-coverage-uncalled-event",
    ]);

    const unwiredBridge = SAMPLE_BRIDGE.replace("pamuExitSettling", "other");
    const unwiredResult = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      SAMPLE_LCOV,
      unwiredBridge,
    );
    expect(unwiredResult.violations.map((v) => v.rule)).toEqual([
      "ipc-coverage-unwired-event",
    ]);
  });

  test("fails cleanly when bindings have no commands or lcov omits required records", () => {
    expect(
      checkIpcWrapperCoverage("export const x = 1;\n", SAMPLE_LCOV)
        .violations[0]?.rule,
    ).toBe("ipc-coverage-no-commands");
    expect(
      parseFileLineHits("SF:other.ts\nDA:1,1\nend_of_record", "bindings.ts"),
    ).toBeNull();
    expect(
      checkIpcWrapperCoverage(
        SAMPLE_BINDINGS,
        "SF:other.ts\nDA:1,1\nend_of_record",
        SAMPLE_BRIDGE,
      ).violations[0]?.rule,
    ).toBe("ipc-coverage-missing-lcov-record");
  });

  test("resolves project-relative lcov SF entries against lcovBaseDir", () => {
    const projectRelativeLcov = SAMPLE_LCOV.replace(
      "SF:packages\\contracts\\bindings.ts",
      "SF:..\\..\\packages\\contracts\\bindings.ts",
    ).replace(
      "SF:apps\\desktop\\ui\\agent\\bridge.ts",
      "SF:ui\\agent\\bridge.ts",
    );
    const result = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      projectRelativeLcov,
      SAMPLE_BRIDGE,
      "apps/desktop",
    );
    expect(result.violations).toEqual([]);
    expect(result.covered).toBe(2);
    expect(result.coveredEvents).toBe(2);
  });
});
