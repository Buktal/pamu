/**
 * Unit tests for the AST-backed runtime IPC wrapper & event coverage gate (`scripts/check-ipc-coverage.ts`).
 */

import { describe, expect, test } from "bun:test";
import {
  checkIpcWrapperCoverage,
  extractBridgeEventLines,
  extractGeneratedCommands,
  extractGeneratedEvents,
  parseFileLineHits,
} from "#scripts/check-ipc-coverage.ts";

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

  test("handles multiline command wrappers, nested generics in makeEvent, and multiline bridge calls", () => {
    const multilineBindings = [
      "// 中文注释 offset test",
      "export const commands = {",
      "  complexCmd: (",
      "    input: Record<string, Array<number>>,",
      "    options?: InvokeOptions,",
      "  ) =>",
      "    typedError<Map<string, Result<string, number>>, CommandFailureEnvelope>(",
      '      __TAURI_INVOKE("complex_cmd", { input }, options),',
      "    ),",
      "} as const;",
      "export const events = {",
      "  nestedEvent: makeEvent<",
      "    Record<string, Array<MenuAction>>,",
      "    Record<string, Array<MenuAction>>",
      '  >("pamu://nested"),',
      "};",
    ].join("\n");
    const multilineBridge = [
      "const HOST_EVENT_LISTENERS = {",
      "  [NESTED_EVENT]: (onPayload) =>",
      "    listenGeneratedEvent(",
      "      ipcEvents.nestedEvent,",
      "      onPayload,",
      "    ),",
      "};",
    ].join("\n");

    expect(extractGeneratedCommands(multilineBindings)).toEqual([
      { tsName: "complexCmd", rustName: "complex_cmd", bodyLine: 8 },
    ]);
    expect(extractGeneratedEvents(multilineBindings)).toEqual([
      { tsName: "nestedEvent", eventName: "pamu://nested" },
    ]);
    expect([...extractBridgeEventLines(multilineBridge).entries()]).toEqual([
      ["nestedEvent", 3],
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

  test("aggregates hits across multiple lcov SF sections for the same source file", () => {
    const multiSectionLcov = [
      "TN:",
      "SF:packages/contracts/bindings.ts",
      "DA:5,1",
      "DA:8,0",
      "end_of_record",
      "TN:",
      "SF:packages/contracts/bindings.ts",
      "DA:5,0",
      "DA:8,4",
      "end_of_record",
      "TN:",
      "SF:apps/desktop/ui/agent/bridge.ts",
      "DA:3,1",
      "DA:5,0",
      "end_of_record",
      "TN:",
      "SF:apps/desktop/ui/agent/bridge.ts",
      "DA:5,2",
      "end_of_record",
    ].join("\n");
    const hits = parseFileLineHits(
      multiSectionLcov,
      "packages/contracts/bindings.ts",
    );
    expect(hits?.get(5)).toBe(1);
    expect(hits?.get(8)).toBe(4);

    const result = checkIpcWrapperCoverage(
      SAMPLE_BINDINGS,
      multiSectionLcov,
      SAMPLE_BRIDGE,
    );
    expect(result.violations).toEqual([]);
    expect(result.covered).toBe(2);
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

  test("fails closed on empty bridge source, unextracted __TAURI_INVOKE calls, or missing lcov records", () => {
    expect(
      checkIpcWrapperCoverage("export const x = 1;\n", SAMPLE_LCOV)
        .violations[0]?.rule,
    ).toBe("ipc-coverage-no-commands");
    expect(
      checkIpcWrapperCoverage(SAMPLE_BINDINGS, SAMPLE_LCOV, "").violations.map(
        (v) => v.rule,
      ),
    ).toEqual(["ipc-coverage-missing-bridge-source"]);

    const extraInvokeBindings = `${SAMPLE_BINDINGS}\nexport const extra = () => __TAURI_INVOKE("stray_cmd");\n`;
    expect(
      checkIpcWrapperCoverage(
        extraInvokeBindings,
        SAMPLE_LCOV,
        SAMPLE_BRIDGE,
      ).violations.map((v) => v.rule),
    ).toEqual(["ipc-coverage-parse-mismatch"]);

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
