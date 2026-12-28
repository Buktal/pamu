// Entry point: dispatches standalone bridge subcommands or runs the interactive stdin session loop.
import { createInterface, type Interface } from "node:readline";
import { ClaudeBridgeSession } from "@/session";
import { parseBridgeControlCommand, tryRunStandaloneMode } from "./commands";
import { type BridgeEvent, errorText, requireClaudeExecutable } from "./state";

// Writes one bridge event as newline-delimited JSON to stdout.
function writeEvent(event: BridgeEvent) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

// Main loop: startup validation and line-delimited command dispatch.
async function main(
  input: Interface,
  executable: string | undefined,
  bridgeSession: ClaudeBridgeSession,
) {
  requireClaudeExecutable(executable);
  for await (const line of input) {
    await bridgeSession.handleCommand(parseBridgeControlCommand(line));
    if (bridgeSession.isClosing()) break;
  }
}

const executable = process.argv[2];
if (!(await tryRunStandaloneMode(process.argv[3], executable, process.cwd()))) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const bridgeSession = new ClaudeBridgeSession({
    executable,
    initialSessionId: process.argv[3],
    emit: writeEvent,
  });
  try {
    await main(input, executable, bridgeSession);
  } catch (error) {
    writeEvent({ type: "disconnected", reason: errorText(error) });
  } finally {
    await bridgeSession.close();
    input.close();
    process.stdin.pause();
  }
}
