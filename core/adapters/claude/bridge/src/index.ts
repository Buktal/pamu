// Entry point: dispatches standalone bridge subcommands or runs the interactive stdin command loop.
import { createInterface, type Interface } from "node:readline";
import type { ProviderCommand as Command } from "@pamu/contracts";
import { handleBridgeCommand, tryRunStandaloneMode } from "./commands";
import { dismissRequests, emit, errorText, executable, runtime } from "./state";

// Main loop: startup validation and line-delimited command dispatch.
async function main(input: Interface) {
  if (!executable) throw new Error("缺少 Claude 可执行文件路径。");
  for await (const line of input) {
    await handleBridgeCommand(JSON.parse(line) as Command);
    if (runtime.closing) break;
  }
}

if (!(await tryRunStandaloneMode(process.argv[3]))) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    await main(input);
  } catch (error) {
    emit({ type: "disconnected", reason: errorText(error) });
  } finally {
    runtime.closing = true;
    dismissRequests();
    const run = runtime.current;
    if (run) {
      run.abort.abort();
      await run.done;
    }
    input.close();
    process.stdin.pause();
  }
}
