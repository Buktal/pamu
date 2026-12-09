/**
 * Builds and validates a deterministic Tauri v2 static updater manifest (`latest.json`)
 * across all four supported desktop release targets, failing closed on any missing
 * platform artifact, invalid minisign Ed25519 signature, checksum mismatch, or collision.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeFileSha256 } from "./release-utils.mjs";

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ISO8601_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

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

// Validates a SemVer 2.0.0 version string without a leading "v" prefix.
export function isValidSemVer(version) {
  return typeof version === "string" && SEMVER_PATTERN.test(version);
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
  return parsed.toString().replace(/\/+$/, "");
}

// Validates a base64-encoded minisign Ed25519 signature box produced by Tauri CLI.
export function validateMinisignSignature(rawSignature) {
  if (typeof rawSignature !== "string") {
    return {
      valid: false,
      normalized: null,
      reason: "Signature must be a string",
    };
  }
  const normalized = rawSignature.replace(/\s+/g, "");
  if (
    normalized.length === 0 ||
    normalized.length % 4 !== 0 ||
    !BASE64_PATTERN.test(normalized)
  ) {
    return {
      valid: false,
      normalized: null,
      reason:
        "Invalid minisign signature: payload is empty or not valid base64",
    };
  }

  const decoded = Buffer.from(normalized, "base64").toString("utf8").trim();
  const lines = decoded.split(/\r?\n/).map((line) => line.trim());
  if (lines.length < 4) {
    return {
      valid: false,
      normalized: null,
      reason:
        "Invalid minisign signature: expected a 4-line minisign signature box",
    };
  }
  if (!lines[0].startsWith("untrusted comment:")) {
    return {
      valid: false,
      normalized: null,
      reason: "Invalid minisign signature: missing untrusted comment header",
    };
  }
  if (!lines[2].startsWith("trusted comment:")) {
    return {
      valid: false,
      normalized: null,
      reason: "Invalid minisign signature: missing trusted comment header",
    };
  }

  if (
    lines[1].length % 4 !== 0 ||
    !BASE64_PATTERN.test(lines[1]) ||
    lines[3].length % 4 !== 0 ||
    !BASE64_PATTERN.test(lines[3])
  ) {
    return {
      valid: false,
      normalized: null,
      reason:
        "Invalid minisign signature: signature lines are not valid base64",
    };
  }

  const sigBytes = Buffer.from(lines[1], "base64");
  const isValidAlgorithm =
    sigBytes.length === 74 &&
    sigBytes[0] === 0x45 &&
    (sigBytes[1] === 0x44 || sigBytes[1] === 0x64);
  if (!isValidAlgorithm) {
    return {
      valid: false,
      normalized: null,
      reason:
        "Invalid minisign signature: expected a 74-byte Ed25519 minisign signature",
    };
  }

  const globalSigBytes = Buffer.from(lines[3], "base64");
  if (globalSigBytes.length !== 64) {
    return {
      valid: false,
      normalized: null,
      reason: "Invalid minisign signature: expected a 64-byte global signature",
    };
  }

  return { valid: true, normalized, reason: null };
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
async function collectPlatformEntry(platform, platformDir, normalizedBaseUrl) {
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

  const rawSig = await readFile(join(platformDir, sigName), "utf8");
  const sigCheck = validateMinisignSignature(rawSig);
  if (!sigCheck.valid) {
    throw new Error(
      `${sigCheck.reason} (platform "${platform}", file "${sigName}")`,
    );
  }

  const sha256 = await computeFileSha256(artifactPath);
  if (fileNames.includes("SHA256SUMS")) {
    const sums = parseSha256Sums(
      await readFile(join(platformDir, "SHA256SUMS"), "utf8"),
    );
    const recorded = sums.get(artifactName);
    if (recorded && recorded !== sha256) {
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
      signature: sigCheck.normalized,
      url: downloadUrl,
    },
  };
}

// Aggregates all four desktop platforms into a deterministic Tauri v2 update manifest.
export async function buildUpdateManifest({
  version,
  notes = "",
  pubDate,
  baseUrl,
  artifactsDir,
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

  checksums.sort((left, right) => left.artifact.localeCompare(right.artifact));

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
}) {
  const result = await buildUpdateManifest({
    version,
    notes,
    pubDate,
    baseUrl,
    artifactsDir,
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
  const options = {
    version: "",
    notes: "",
    notesFile: null,
    pubDate: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    baseUrl: "",
    artifactsDir: "",
    outputPath: "",
    checksumsOutputPath: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version") {
      options.version = argv[++index] ?? "";
    } else if (arg === "--notes") {
      options.notes = argv[++index] ?? "";
    } else if (arg === "--notes-file") {
      options.notesFile = argv[++index] ?? "";
    } else if (arg === "--pub-date") {
      options.pubDate = argv[++index] ?? "";
    } else if (arg === "--base-url") {
      options.baseUrl = argv[++index] ?? "";
    } else if (arg === "--artifacts-dir") {
      options.artifactsDir = argv[++index] ?? "";
    } else if (arg === "--output") {
      options.outputPath = argv[++index] ?? "";
    } else if (arg === "--checksums-output") {
      options.checksumsOutputPath = argv[++index] ?? "";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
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
  });

  console.log(
    `Generated ${options.outputPath} for v${result.manifest.version} covering ${REQUIRED_PLATFORMS.join(", ")}.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await runCli();
}
