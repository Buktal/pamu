/**
 * Generates a deterministic legacy Pamu v1 SQLite database (`PRAGMA user_version = 1`)
 * using Node 24's built-in `node:sqlite` so packaged desktop smoke scripts can verify
 * real forward migrations and automatic `pre-migration` backup creation.
 * Mirrors the Rust v1 schema in `core/runtime/src/storage/migrations.rs::migrate_to_v1`.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const LEGACY_SMOKE_SCHEMA_VERSION = 1;
export const DEFAULT_THREAD_ID_HEX = "0102030405060708090a0b0c0d0e0f10";
export const DEFAULT_TURN_ID_HEX = "1112131415161718191a1b1c1d1e1f20";
export const LEGACY_SMOKE_PROMPT = "Smoke check: legacy v1 prompt";
export const LEGACY_SMOKE_RESPONSE = "Smoke check: migrated from schema v1.";

// Creates a minimal valid Pamu schema v1 database containing one thread and one completed turn.
export function seedLegacySmokeDb(outputPath, options = {}) {
  const resolvedPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const candidate = `${resolvedPath}${suffix}`;
    if (fs.existsSync(candidate)) {
      fs.rmSync(candidate, { force: true });
    }
  }

  const workspacePath =
    options.workspacePath ??
    (process.platform === "win32"
      ? "C:\\pamu-legacy-smoke-workspace"
      : "/tmp/pamu-legacy-smoke-workspace");
  const threadId = Buffer.from(
    options.threadIdHex ?? DEFAULT_THREAD_ID_HEX,
    "hex",
  );
  const turnId = Buffer.from(options.turnIdHex ?? DEFAULT_TURN_ID_HEX, "hex");

  const db = new DatabaseSync(resolvedPath);
  try {
    db.exec(`
      CREATE TABLE threads (
        id BLOB PRIMARY KEY NOT NULL,
        workspace TEXT NOT NULL,
        provider TEXT NOT NULL,
        executable_path TEXT,
        native_session TEXT,
        seq INTEGER NOT NULL DEFAULT 0,
        server_url TEXT
      );
      CREATE TABLE turns (
        thread_id BLOB NOT NULL REFERENCES threads(id),
        id BLOB NOT NULL,
        prompt TEXT NOT NULL,
        response TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        error TEXT,
        PRIMARY KEY (thread_id, id)
      );
    `);

    db.prepare(
      `INSERT INTO threads (id, workspace, provider, executable_path, native_session, seq, server_url)
       VALUES (?, ?, ?, NULL, NULL, 1, NULL)`,
    ).run(threadId, workspacePath, "claude");

    db.prepare(
      `INSERT INTO turns (thread_id, id, prompt, response, status, error)
       VALUES (?, ?, ?, ?, 'completed', NULL)`,
    ).run(threadId, turnId, LEGACY_SMOKE_PROMPT, LEGACY_SMOKE_RESPONSE);

    db.exec(`PRAGMA user_version = ${LEGACY_SMOKE_SCHEMA_VERSION};`);
  } finally {
    db.close();
  }

  return {
    path: resolvedPath,
    schemaVersion: LEGACY_SMOKE_SCHEMA_VERSION,
    workspacePath,
  };
}

// Executes the CLI entry point: `node scripts/release/seed-legacy-smoke-db.mjs <output-path>`.
function runCli() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    console.error(
      "Usage: node scripts/release/seed-legacy-smoke-db.mjs <output-sqlite-path>",
    );
    process.exit(1);
  }
  const result = seedLegacySmokeDb(outputPath);
  console.log(
    `Seeded legacy Pamu v${result.schemaVersion} smoke database at ${result.path}`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
