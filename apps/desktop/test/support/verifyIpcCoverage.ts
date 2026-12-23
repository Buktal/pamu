/**
 * Runtime IPC exhaustiveness preload hook for `apps/desktop` full-suite test runs.
 * When `CHECK_IPC_COVERAGE=1` is set, verifies after tests complete that every generated
 * `TAURI_INVOKE(...)` command and `events` channel in `packages/contracts/bindings.ts` was
 * genuinely dispatched or subscribed through `installFakeTauriBridge`.
 */
import { afterAll, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRecordedIpcCoverage } from "./fakeTauriBridge";

function extractGeneratedIpcInventory(bindingsSource: string): {
  commands: string[];
  events: string[];
} {
  const commands = [
    ...new Set(
      [...bindingsSource.matchAll(/TAURI_INVOKE\("([^"]+)"/g)].map(
        (match) => match[1] ?? "",
      ),
    ),
  ]
    .filter(Boolean)
    .sort();

  const eventsBlock =
    /export const events = \{([\s\S]*?)\n\};/.exec(bindingsSource)?.[1] ?? "";
  const events = [
    ...new Set(
      [...eventsBlock.matchAll(/makeEvent<[^>]+>\("([^"]+)"\)/g)].map(
        (match) => match[1] ?? "",
      ),
    ),
  ]
    .filter(Boolean)
    .sort();

  return { commands, events };
}

if (process.env.CHECK_IPC_COVERAGE === "1") {
  afterAll(() => {
    const contractsEntry = fileURLToPath(
      import.meta.resolve("@pamu/contracts"),
    );
    const bindingsPath = path.join(path.dirname(contractsEntry), "bindings.ts");
    const { commands, events } = extractGeneratedIpcInventory(
      fs.readFileSync(bindingsPath, "utf8"),
    );
    const recorded = getRecordedIpcCoverage();
    const missingCommands = commands.filter(
      (cmd) => !recorded.commands.has(cmd),
    );
    const missingEvents = events.filter((evt) => !recorded.events.has(evt));

    expect(commands.length).toBeGreaterThan(0);
    expect(events.length).toBeGreaterThan(0);
    expect(missingCommands).toEqual([]);
    expect(missingEvents).toEqual([]);
  });
}
