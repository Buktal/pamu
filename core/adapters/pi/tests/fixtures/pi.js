import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function finish(text) {
  emit({ type: "message_start", message: { role: "assistant" } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  emit({ type: "agent_settled" });
}

if (process.argv.includes("--version")) {
  console.log("1.0.0");
} else {
  const args = process.argv.slice(2);
  if (args[args.indexOf("--mode") + 1] !== "rpc" || !args.includes("--extension")) {
    throw new Error("Pi must run RPC with the permission extension");
  }
  const resumed = args.includes("--session");
  let sessionFile = resumed ? resolve(args[args.indexOf("--session") + 1]) : resolve("pi-fixture.jsonl");
  if (resumed && !existsSync(sessionFile)) {
    throw new Error("Pi must resume the original session file");
  }
  writeFileSync(sessionFile, "", { flag: "a" });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const command = JSON.parse(line);
    const { id, type } = command;
    switch (type) {
      case "get_state":
        emit({ type: "response", command: type, id, success: true, data: { sessionFile } });
        break;
      case "get_entries": {
        const raw = readFileSync(sessionFile, "utf8").trim();
        const entries = raw
          ? raw
              .split(/\r?\n/)
              .filter(Boolean)
              .map((row) => JSON.parse(row))
          : [];
        emit({ type: "response", command: type, id, success: true, data: { entries } });
        break;
      }
      case "fork": {
        const raw = readFileSync(sessionFile, "utf8").trim();
        const entries = raw
          ? raw
              .split(/\r?\n/)
              .filter(Boolean)
              .map((row) => JSON.parse(row))
          : [];
        const idx = entries.findIndex((entry) => entry.id === command.entryId);
        if (idx === -1) {
          emit({
            type: "response",
            command: type,
            id,
            success: false,
            error: `Unknown entry ${command.entryId}`,
          });
          break;
        }
        const kept = entries.slice(0, idx + 1);
        writeFileSync(
          sessionFile,
          kept.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
          "utf8",
        );
        emit({
          type: "response",
          command: type,
          id,
          success: true,
          data: { sessionFile, entryId: command.entryId },
        });
        break;
      }
      case "prompt":
        emit({ type: "response", command: type, id, success: true });
        emit({ type: "agent_start" });
        if (command.message === "crash") {
          emit({ type: "message_start", message: { role: "assistant" } });
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "half" } });
          process.exit(1);
        }
        if (command.message === "approve" || command.message === "crash-approval") {
          emit({ type: "extension_ui_request", method: "confirm", id: "confirm", title: "Write", message: "fixture" });
          if (command.message === "crash-approval") {
            process.exit(1);
          }
        } else if (command.message !== "interrupt") {
          finish(resumed ? "resumed" : "new");
        }
        break;
      case "extension_ui_response":
        if (id === "confirm" && command.confirmed) {
          emit({ type: "extension_ui_request", method: "select", id: "question", title: "Pick a color", options: ["Red", "Blue"] });
        } else if (id === "question") {
          finish(command.value);
        }
        break;
      case "abort":
        emit({ type: "response", command: type, id, success: true });
        emit({ type: "agent_settled" });
        break;
    }
  }
}
