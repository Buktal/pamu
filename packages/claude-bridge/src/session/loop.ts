// Non-starving stdin command dispatcher ensuring `interrupt`, `respond`, and `shutdown`
// execute immediately even while an async turn prep or SDK control call is in flight.
import {
  type BridgeControlCommand,
  parseBridgeControlCommand,
} from "@/commands";
import type { ClaudeBridgeSession } from "./session";

// Returns whether `command` performs asynchronous I/O or SDK control RPCs that must not stall stdin reads.
function isAsyncTurnCommand(command: BridgeControlCommand): boolean {
  return (
    command.type === "start" ||
    command.type === "compact" ||
    command.type === "steer" ||
    command.type === "cancelSubagent"
  );
}

// Consumes line-delimited JSON commands without letting slow turn/control RPCs starve `interrupt` or `shutdown`.
export async function runBridgeCommandLoop(
  lines: AsyncIterable<string>,
  bridgeSession: ClaudeBridgeSession,
): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  try {
    for await (const line of lines) {
      const command = parseBridgeControlCommand(line);
      if (isAsyncTurnCommand(command)) {
        const task = bridgeSession
          .handleCommand(command)
          .catch(() => {})
          .finally(() => {
            inFlight.delete(task);
          });
        inFlight.add(task);
      } else {
        await bridgeSession.handleCommand(command);
      }
      if (bridgeSession.isClosing()) break;
    }
  } finally {
    await bridgeSession.close();
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
  }
}
