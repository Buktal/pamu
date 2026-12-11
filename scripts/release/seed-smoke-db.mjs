/**
 * Generates packaged-startup SQLite fixtures from the runtime's current baseline.
 * The DDL and schema version belong to core/runtime/src/storage/schema.rs.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const schemaSource = fs.readFileSync(
  new URL("../../core/runtime/src/storage/schema.rs", import.meta.url),
  "utf8",
);
const schemaVersion = Number(
  schemaSource.match(/pub const CURRENT_SCHEMA_VERSION: i64 = (\d+);/)[1],
);
const baselineSql = [
  "BASELINE_CORE_AND_SEARCH_SQL",
  "BASELINE_SUBSYSTEM_TABLES_SQL",
].map(
  (name) =>
    schemaSource.match(new RegExp(`const ${name}: &str = r"([\\s\\S]*?)";`))[1],
);

// Creates a current, higher-version, or corrupt database for disposable startup checks.
export function seedSmokeDb(outputPath, kind = "current") {
  if (!["current", "higher-version", "corrupt"].includes(kind)) {
    throw new Error(`Unknown smoke fixture: ${kind}`);
  }
  const resolvedPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${resolvedPath}${suffix}`, { force: true });
  }
  if (kind === "corrupt") {
    fs.writeFileSync(
      resolvedPath,
      "Pamu smoke fixture: invalid SQLite database\n",
    );
    return { path: resolvedPath, kind };
  }
  const workspace = path.join(path.dirname(resolvedPath), "smoke-workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const workspaceId = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
  const threadId = Buffer.from("101112131415161718191a1b1c1d1e1f", "hex");
  const turnId = Buffer.from("202122232425262728292a2b2c2d2e2f", "hex");
  const db = new DatabaseSync(resolvedPath);
  try {
    db.exec(
      `PRAGMA foreign_keys = ON; BEGIN IMMEDIATE; ${baselineSql.join("\n")}`,
    );
    db.prepare(
      "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, 'Smoke workspace', 0)",
    ).run(workspaceId, workspace, workspace);
    db.prepare(
      "INSERT INTO threads (id, workspace_id, workspace, provider, instance_id, seq, title) VALUES (?, ?, ?, 'claude', 'smoke-instance', 1, 'Smoke thread')",
    ).run(threadId, workspaceId, workspace);
    db.prepare(
      "INSERT INTO turns (thread_id, id, ordinal, prompt, status) VALUES (?, ?, 1, 'Smoke check: current baseline', 'completed')",
    ).run(threadId, turnId);
    db.prepare(
      "INSERT INTO composer_drafts (thread_id, text, updated_at) VALUES (?, 'Smoke draft', 0)",
    ).run(threadId);
    db.exec(
      `PRAGMA user_version = ${schemaVersion + (kind === "higher-version" ? 1 : 0)}; COMMIT;`,
    );
  } finally {
    db.close();
  }
  return { path: resolvedPath, schemaVersion };
}

// Executes the fixture CLI with an explicit disposable database destination.
function runCli() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    throw new Error(
      "Usage: node scripts/release/seed-smoke-db.mjs <output-path> [current|higher-version|corrupt]",
    );
  }
  const result = seedSmokeDb(outputPath, process.argv[3]);
  console.log(`Seeded Pamu smoke database at ${result.path}`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli();
}
