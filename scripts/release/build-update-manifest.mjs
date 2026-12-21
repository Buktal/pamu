/**
 * Builds and validates a deterministic Tauri v2 static updater manifest (`latest.json`)
 * across all four supported desktop release targets, delegating Ed25519 cryptographic
 * signature verification to `cargo xtask verify-sig` (`minisign-verify`) and failing closed
 * on any missing platform artifact, forged signature, checksum mismatch, or filename collision.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { computeFileSha256, isValidSemVer } from "./release-utils.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_TAURI_CONFIG_PATH = join(
  REPO_ROOT,
  "apps",
  "desktop",
  "src-tauri",
  "tauri.conf.json",
);

const ISO8601_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const PLATFORM_ARTIFACT_SUFFIXES = new Map([
  ["darwin-aarch64", ".app.tar.gz"],
  ["darwin-x86_64", ".app.tar.gz"],
  ["linux-x86_64", ".AppImage"],
  ["windows-x86_64", "-setup.exe"],
]);

// Deterministic sorted list of required Tauri v2 updater platform keys.
export const REQUIRED_PLATFORMS = Object.freeze([
  ...PLATFORM_ARTIFACT_SUFFIXES.keys(),
]);

let cachedXtaskBinPath = null;

// Resolves `PAMU_XTASK_BIN` (failing closed if missing) or builds `xtask` once per process via Cargo fingerprinting.
function resolveXtaskBinary() {
  const configuredBin = process.env.PAMU_XTASK_BIN?.trim();
  if (configuredBin) {
    if (!existsSync(configuredBin)) {
      throw new Error(
        `PAMU_XTASK_BIN points to a missing xtask binary: ${configuredBin}`,
      );
    }
    return configuredBin;
  }
  if (cachedXtaskBinPath && existsSync(cachedXtaskBinPath)) {
    return cachedXtaskBinPath;
  }
  const binaryName = process.platform === "win32" ? "xtask.exe" : "xtask";
  const targetDir = process.env.CARGO_TARGET_DIR
    ? resolve(process.env.CARGO_TARGET_DIR)
    : join(REPO_ROOT, "target");
  const candidate = join(targetDir, "debug", binaryName);
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--quiet",
      "--package",
      "xtask",
      "--no-default-features",
    ],
    {
      cwd: REPO_ROOT,
      stdio: "pipe",
      encoding: "utf8",
    },
  );
  if (!existsSync(candidate)) {
    throw new Error(`Expected built xtask binary at ${candidate}`);
  }
  cachedXtaskBinPath = candidate;
  return candidate;
}

/**
 * Cryptographically verifies an artifact and `.sig` file via `xtask verify-sig`.
 * @param {{
 *   artifactPath: string;
 *   sigPath: string;
 *   pubkey?: string | null;
 *   tauriConfigPath?: string;
 * }} options
 */
export function verifyMinisignArtifact({
  artifactPath,
  sigPath,
  pubkey = null,
  tauriConfigPath = DEFAULT_TAURI_CONFIG_PATH,
}) {
  const xtaskBin = resolveXtaskBinary();
  const args = ["verify-sig"];
  if (pubkey) {
    args.push("--pubkey", pubkey);
  } else {
    args.push("--tauri-config", tauriConfigPath);
  }
  args.push("--artifact", artifactPath, "--sig", sigPath);
  try {
    execFileSync(xtaskBin, args, {
      cwd: REPO_ROOT,
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    const detail = stderr || error?.message || "unknown verification failure";
    throw new Error(`Invalid minisign signature: ${detail}`);
  }
}

// Validates an ISO-8601 UTC timestamp string suitable for Tauri `pub_date`.
export function isValidIso8601Utc(pubDate) {
  if (typeof pubDate !== "string" || !ISO8601_UTC_PATTERN.test(pubDate)) {
    return false;
  }
  const timestamp = Date.parse(pubDate);
  return Number.isFinite(timestamp);
}

// Validates and normalizes an HTTPS download base URL with no embedded credentials.
export function validateHttpsBaseUrl(rawBaseUrl) {
  if (typeof rawBaseUrl !== "string" || rawBaseUrl.trim().length === 0) {
    throw new Error("Release download base URL must be a non-empty HTTPS URL");
  }
  let parsed;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw new Error(`Invalid release download base URL: "${rawBaseUrl}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `Release download base URL must use HTTPS, received "${parsed.protocol}"`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(
      `Release download base URL is missing a hostname: "${rawBaseUrl}"`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Release download base URL must not contain embedded credentials",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "Release download base URL must not contain query or hash fragments",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

// Parses a SHA256SUMS file into a Map<filename, lowercaseHexDigest>.
function parseSha256Sums(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line: "${line}"`);
    }
    map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

// Validates a single platform directory and returns its manifest entry and checksum record.
async function collectPlatformEntry(
  platform,
  platformDir,
  normalizedBaseUrl,
  { pubkey, tauriConfigPath },
) {
  const suffix = PLATFORM_ARTIFACT_SUFFIXES.get(platform);
  let entries;
  try {
    entries = await readdir(platformDir, { withFileTypes: true });
  } catch {
    throw new Error(
      `Missing artifact directory for required platform "${platform}": ${platformDir}`,
    );
  }

  const fileNames = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const matchingArtifacts = fileNames.filter((name) => name.endsWith(suffix));
  if (matchingArtifacts.length !== 1) {
    throw new Error(
      `Expected exactly one ${suffix} updater artifact for "${platform}" in ${platformDir}, found ${matchingArtifacts.length}`,
    );
  }

  const artifactName = matchingArtifacts[0];
  const artifactPath = join(platformDir, artifactName);
  const artifactStat = await stat(artifactPath);
  if (artifactStat.size <= 0) {
    throw new Error(
      `Updater artifact is empty for "${platform}": ${artifactPath}`,
    );
  }

  const sigName = `${artifactName}.sig`;
  if (!fileNames.includes(sigName)) {
    throw new Error(
      `Missing signature file "${sigName}" for platform "${platform}" in ${platformDir}`,
    );
  }

  const sigPath = join(platformDir, sigName);
  const rawSig = await readFile(sigPath, "utf8");
  if (rawSig.trimStart().startsWith("untrusted comment:")) {
    throw new Error(
      `Invalid minisign signature for "${platform}": plaintext minisign .sig is not accepted in Tauri updater manifests; expected base64-wrapped Tauri signature`,
    );
  }
  verifyMinisignArtifact({ artifactPath, sigPath, pubkey, tauriConfigPath });
  const normalizedSig = rawSig.replace(/\s+/g, "");

  const sha256 = await computeFileSha256(artifactPath);
  if (fileNames.includes("SHA256SUMS")) {
    const sums = parseSha256Sums(
      await readFile(join(platformDir, "SHA256SUMS"), "utf8"),
    );
    const recorded = sums.get(artifactName);
    if (!recorded) {
      throw new Error(
        `Missing SHA256SUMS entry for "${artifactName}" (${platform})`,
      );
    }
    if (recorded !== sha256) {
      throw new Error(
        `SHA-256 mismatch for "${artifactName}" (${platform}): expected ${recorded}, computed ${sha256}`,
      );
    }
  }

  const downloadUrl = `${normalizedBaseUrl}/${encodeURIComponent(artifactName)}`;
  return {
    platform,
    artifact: artifactName,
    bytes: artifactStat.size,
    sha256,
    entry: {
      signature: normalizedSig,
      url: downloadUrl,
    },
  };
}

/**
 * Aggregates all four desktop platforms into a deterministic Tauri v2 update manifest.
 * @param {{
 *   version: string;
 *   notes?: string;
 *   pubDate: string;
 *   baseUrl: string;
 *   artifactsDir: string;
 *   pubkey?: string | null;
 *   tauriConfigPath?: string;
 * }} options
 */
export async function buildUpdateManifest({
  version,
  notes = "",
  pubDate,
  baseUrl,
  artifactsDir,
  pubkey = null,
  tauriConfigPath = DEFAULT_TAURI_CONFIG_PATH,
}) {
  if (!isValidSemVer(version)) {
    throw new Error(
      `Invalid SemVer version "${version}". Expected a SemVer string without leading "v".`,
    );
  }
  if (!isValidIso8601Utc(pubDate)) {
    throw new Error(
      `Invalid ISO-8601 UTC pub_date "${pubDate}". Expected format YYYY-MM-DDTHH:mm:ssZ.`,
    );
  }
  const normalizedBaseUrl = validateHttpsBaseUrl(baseUrl);
  if (!artifactsDir || typeof artifactsDir !== "string") {
    throw new Error("artifactsDir is required");
  }

  /** @type {Record<string, { signature: string; url: string }>} */
  const platforms = {};
  const checksums = [];
  const seenAssetNames = new Map();

  for (const platform of REQUIRED_PLATFORMS) {
    const collected = await collectPlatformEntry(
      platform,
      join(artifactsDir, platform),
      normalizedBaseUrl,
      { pubkey, tauriConfigPath },
    );
    if (seenAssetNames.has(collected.artifact)) {
      throw new Error(
        `Duplicate release asset filename "${collected.artifact}" shared by "${seenAssetNames.get(collected.artifact)}" and "${platform}"`,
      );
    }
    seenAssetNames.set(collected.artifact, platform);
    platforms[platform] = collected.entry;
    checksums.push({
      platform: collected.platform,
      artifact: collected.artifact,
      bytes: collected.bytes,
      sha256: collected.sha256,
    });
  }

  checksums.sort((left, right) =>
    left.artifact < right.artifact
      ? -1
      : left.artifact > right.artifact
        ? 1
        : 0,
  );

  const manifest = {
    version,
    notes: String(notes ?? ""),
    pub_date: pubDate,
    platforms,
  };
  const json = `${JSON.stringify(manifest, null, 2)}\n`;

  return { manifest, json, checksums };
}

/**
 * Builds and writes `latest.json` plus an optional combined `SHA256SUMS` file.
 * @param {{
 *   version: string;
 *   notes?: string;
 *   pubDate: string;
 *   baseUrl: string;
 *   artifactsDir: string;
 *   outputPath: string;
 *   checksumsOutputPath?: string | null;
 *   pubkey?: string | null;
 *   tauriConfigPath?: string;
 * }} options
 */
export async function writeUpdateManifest({
  version,
  notes = "",
  pubDate,
  baseUrl,
  artifactsDir,
  outputPath,
  checksumsOutputPath = null,
  pubkey = null,
  tauriConfigPath = DEFAULT_TAURI_CONFIG_PATH,
}) {
  const result = await buildUpdateManifest({
    version,
    notes,
    pubDate,
    baseUrl,
    artifactsDir,
    pubkey,
    tauriConfigPath,
  });

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, result.json, "utf8");

  if (checksumsOutputPath) {
    await mkdir(dirname(checksumsOutputPath), { recursive: true });
    const lines = result.checksums
      .map((item) => `${item.sha256}  ${item.artifact}`)
      .join("\n");
    await writeFile(checksumsOutputPath, `${lines}\n`, "utf8");
  }

  return result;
}

// Parses CLI arguments for the manifest builder entrypoint.
function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      version: { type: "string", default: "" },
      notes: { type: "string", default: "" },
      "notes-file": { type: "string" },
      "pub-date": {
        type: "string",
        default: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      },
      "base-url": { type: "string", default: "" },
      "artifacts-dir": { type: "string", default: "" },
      output: { type: "string", default: "" },
      "checksums-output": { type: "string" },
      pubkey: { type: "string" },
      "tauri-config": { type: "string" },
    },
  });
  return {
    version: values.version,
    notes: values.notes,
    notesFile: values["notes-file"] ?? null,
    pubDate: values["pub-date"],
    baseUrl: values["base-url"],
    artifactsDir: values["artifacts-dir"],
    outputPath: values.output,
    checksumsOutputPath: values["checksums-output"] ?? null,
    pubkey: values.pubkey ?? null,
    tauriConfigPath: values["tauri-config"] ?? DEFAULT_TAURI_CONFIG_PATH,
  };
}

// Executes the manifest builder CLI and prints a concise summary.
async function runCli() {
  const options = parseCliArgs(process.argv.slice(2));
  if (!options.outputPath) {
    throw new Error("--output <path> is required");
  }
  const notes = options.notesFile
    ? await readFile(options.notesFile, "utf8")
    : options.notes;

  const result = await writeUpdateManifest({
    version: options.version,
    notes,
    pubDate: options.pubDate,
    baseUrl: options.baseUrl,
    artifactsDir: options.artifactsDir,
    outputPath: options.outputPath,
    checksumsOutputPath: options.checksumsOutputPath,
    pubkey: options.pubkey,
    tauriConfigPath: options.tauriConfigPath,
  });

  console.log(
    `Generated ${options.outputPath} for v${result.manifest.version} covering ${REQUIRED_PLATFORMS.join(", ")}.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await runCli();
}
