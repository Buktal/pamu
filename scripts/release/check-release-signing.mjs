/**
 * Fail-closed preflight validator for release signing credentials, explicit OS signing toggles,
 * Tauri updater public key validity, and workspace release version alignment.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VALID_MODES = new Set(["release", "preview"]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const WINDOWS_PFX_KEYS = [
  "WINDOWS_CERTIFICATE",
  "WINDOWS_CERTIFICATE_PASSWORD",
];
const WINDOWS_THUMBPRINT_KEYS = ["WINDOWS_CERT_THUMBPRINT"];
const WINDOWS_AZURE_KEYS = [
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_TRUSTED_SIGNING_ENDPOINT",
  "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
  "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
];

const MAC_SIGN_KEYS = [
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_SIGNING_IDENTITY",
];
const MAC_ASC_API_KEYS = [
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
];
const MAC_APPLE_ID_KEYS = ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"];

// Returns true when an environment variable is present and non-blank after trimming.
function hasEnvValue(env, key) {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0;
}

// Lists missing keys from a required credential group.
function listMissingKeys(env, keys) {
  return keys.filter((key) => !hasEnvValue(env, key));
}

// Parses an explicit release toggle that accepts only unset, "", "0", or "1".
export function parseExplicitBooleanFlag(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === null) {
    return false;
  }
  const trimmed = String(raw).trim();
  if (trimmed === "" || trimmed === "0") {
    return false;
  }
  if (trimmed === "1") {
    return true;
  }
  throw new Error(
    `Invalid value "${raw}" for ${name}. Expected unset, "", "0", or "1".`,
  );
}

// Validates a base64-encoded minisign Ed25519 public key configured for Tauri v2 updater.
export function validateTauriPubkey(rawPubkey) {
  if (typeof rawPubkey !== "string" || rawPubkey.trim().length === 0) {
    return {
      valid: false,
      reason: "tauri.conf.json plugins.updater.pubkey is missing or empty",
    };
  }

  const normalized = rawPubkey.replace(/\s+/g, "");
  if (normalized.length % 4 !== 0 || !BASE64_PATTERN.test(normalized)) {
    return {
      valid: false,
      reason: "tauri.conf.json plugins.updater.pubkey is not valid base64",
    };
  }

  const decoded = Buffer.from(normalized, "base64").toString("utf8").trim();
  const lines = decoded.split(/\r?\n/).map((line) => line.trim());
  if (lines.length < 2 || !lines[0].startsWith("untrusted comment:")) {
    return {
      valid: false,
      reason:
        "tauri.conf.json plugins.updater.pubkey must decode to a minisign public key block",
    };
  }

  const keyPayload = lines[1];
  if (keyPayload.length % 4 !== 0 || !BASE64_PATTERN.test(keyPayload)) {
    return {
      valid: false,
      reason:
        "tauri.conf.json plugins.updater.pubkey contains invalid minisign key bytes",
    };
  }

  const keyBytes = Buffer.from(keyPayload, "base64");
  if (keyBytes.length !== 42 || keyBytes[0] !== 0x45 || keyBytes[1] !== 0x64) {
    return {
      valid: false,
      reason:
        "tauri.conf.json plugins.updater.pubkey must be a 42-byte Ed25519 minisign public key",
    };
  }

  return { valid: true, reason: null };
}

// Extracts the [package] version string from a Cargo.toml file.
function extractCargoPackageVersion(cargoTomlText) {
  const packageSection = cargoTomlText.match(/\[package\][\s\S]*?(?=\n\[|$)/);
  if (!packageSection) {
    return null;
  }
  const versionMatch = packageSection[0].match(/^\s*version\s*=\s*"([^"]+)"/m);
  return versionMatch ? versionMatch[1].trim() : null;
}

// Verifies that the target release SemVer matches all desktop and workspace manifests.
export function validateReleaseVersionAlignment({
  expectedVersion,
  rootPackageVersion,
  desktopPackageVersion,
  tauriConfigVersion,
  cargoTomlText,
}) {
  const errors = [];
  if (
    typeof expectedVersion !== "string" ||
    !SEMVER_PATTERN.test(expectedVersion)
  ) {
    errors.push(
      `Expected release version "${expectedVersion}" is not a valid SemVer string (without leading "v")`,
    );
    return { ok: false, errors };
  }

  const cargoVersion = extractCargoPackageVersion(cargoTomlText ?? "");
  const checks = [
    ["package.json", rootPackageVersion],
    ["apps/desktop/package.json", desktopPackageVersion],
    ["apps/desktop/src-tauri/tauri.conf.json", tauriConfigVersion],
    ["apps/desktop/src-tauri/Cargo.toml", cargoVersion],
  ];

  for (const [label, actual] of checks) {
    if (actual !== expectedVersion) {
      errors.push(
        `Version mismatch in ${label}: expected "${expectedVersion}", found "${actual ?? "<missing>"}"`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

// Resolves which complete Windows Authenticode credential profile is available, if any.
function resolveWindowsSigningProfile(env) {
  const profiles = [
    { name: "pfx", keys: WINDOWS_PFX_KEYS },
    { name: "thumbprint", keys: WINDOWS_THUMBPRINT_KEYS },
    { name: "azure-trusted-signing", keys: WINDOWS_AZURE_KEYS },
  ];

  for (const profile of profiles) {
    if (listMissingKeys(env, profile.keys).length === 0) {
      return { ok: true, provider: profile.name, missingByProfile: null };
    }
  }

  const missingByProfile = profiles.map(
    (profile) =>
      `${profile.name} (missing: ${listMissingKeys(env, profile.keys).join(", ")})`,
  );
  return { ok: false, provider: null, missingByProfile };
}

// Validates optional Windows Authenticode signing credentials when `PAMU_ENABLE_WINDOWS_SIGN=1`.
function validateWindowsSigningSection(env, enabled, errors) {
  if (!enabled) {
    return { enabled: false, mode: "unsigned-preview", provider: null };
  }
  const profile = resolveWindowsSigningProfile(env);
  if (profile.ok) {
    return { enabled: true, mode: "signed", provider: profile.provider };
  }
  errors.push(
    `PAMU_ENABLE_WINDOWS_SIGN=1 requires a complete Windows Authenticode credential set: ${profile.missingByProfile.join("; ")}`,
  );
  return { enabled: false, mode: "unsigned-preview", provider: null };
}

// Validates optional macOS Developer ID signing and notarization credentials when `PAMU_ENABLE_MAC_SIGN=1`.
function validateMacSigningSection(env, enabled, errors) {
  if (!enabled) {
    return {
      enabled: false,
      mode: "unsigned-preview",
      notarizationProvider: null,
    };
  }
  const missingSign = listMissingKeys(env, MAC_SIGN_KEYS);
  if (missingSign.length > 0) {
    errors.push(
      `PAMU_ENABLE_MAC_SIGN=1 requires macOS signing credentials (missing: ${missingSign.join(", ")})`,
    );
  }
  const missingAsc = listMissingKeys(env, MAC_ASC_API_KEYS);
  const missingAppleId = listMissingKeys(env, MAC_APPLE_ID_KEYS);
  let notarizationProvider = null;
  if (missingAsc.length === 0) {
    notarizationProvider = "app-store-connect-api";
  } else if (missingAppleId.length === 0) {
    notarizationProvider = "apple-id";
  } else {
    errors.push(
      `PAMU_ENABLE_MAC_SIGN=1 requires complete Apple notarization credentials: app-store-connect-api (missing: ${missingAsc.join(", ")}) or apple-id (missing: ${missingAppleId.join(", ")})`,
    );
  }
  if (missingSign.length === 0 && notarizationProvider) {
    return {
      enabled: true,
      mode: "signed-and-notarized",
      notarizationProvider,
    };
  }
  return {
    enabled: false,
    mode: "unsigned-preview",
    notarizationProvider: null,
  };
}

// Parses an explicit boolean flag while collecting validation errors instead of throwing early.
function readSigningFlagOrRecordError(env, name, errors) {
  try {
    return parseExplicitBooleanFlag(env, name);
  } catch (error) {
    errors.push(error.message);
    return false;
  }
}

// Validates release signing flags, credentials, and Tauri updater public key configuration.
export function validateReleaseSigning({
  mode = "release",
  env = process.env,
  tauriConfig,
}) {
  /** @type {string[]} */
  const errors = [];
  if (!VALID_MODES.has(mode)) {
    errors.push(
      `Invalid signing check mode "${mode}". Expected "release" or "preview".`,
    );
  }

  const windowsSignEnabled = readSigningFlagOrRecordError(
    env,
    "PAMU_ENABLE_WINDOWS_SIGN",
    errors,
  );
  const macSignEnabled = readSigningFlagOrRecordError(
    env,
    "PAMU_ENABLE_MAC_SIGN",
    errors,
  );

  const pubkeyCheck = validateTauriPubkey(
    tauriConfig?.plugins?.updater?.pubkey,
  );
  const hasUpdaterKey = hasEnvValue(env, "TAURI_SIGNING_PRIVATE_KEY");
  const updaterSummary = {
    enabled: mode === "release" || hasUpdaterKey,
    hasPrivateKey: hasUpdaterKey,
    hasPassword: hasEnvValue(env, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"),
    pubkeyValid: pubkeyCheck.valid,
  };

  if (mode === "release") {
    if (!hasUpdaterKey) {
      errors.push(
        "TAURI_SIGNING_PRIVATE_KEY is required in release mode to generate Ed25519 updater signatures.",
      );
    }
    if (!pubkeyCheck.valid && pubkeyCheck.reason) {
      errors.push(pubkeyCheck.reason);
    }
  }

  const windowsSummary = validateWindowsSigningSection(
    env,
    windowsSignEnabled,
    errors,
  );
  const macosSummary = validateMacSigningSection(env, macSignEnabled, errors);

  return {
    ok: errors.length === 0,
    mode,
    errors,
    summary: {
      updater: updaterSummary,
      windows: windowsSummary,
      macos: macosSummary,
    },
  };
}

// Parses CLI flags for the signing preflight entrypoint.
function parseCliArgs(argv) {
  const options = {
    mode: "release",
    tauriConfigPath: "apps/desktop/src-tauri/tauri.conf.json",
    expectedVersion: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode") {
      options.mode = argv[++index] ?? "";
    } else if (arg === "--tauri-config") {
      options.tauriConfigPath = argv[++index] ?? "";
    } else if (arg === "--expected-version") {
      options.expectedVersion = argv[++index] ?? "";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

// Executes the signing preflight CLI and exits non-zero on any fail-closed check error.
async function runCli() {
  const options = parseCliArgs(process.argv.slice(2));
  const tauriConfig = JSON.parse(
    await readFile(options.tauriConfigPath, "utf8"),
  );
  const result = validateReleaseSigning({
    mode: options.mode,
    env: process.env,
    tauriConfig,
  });

  const allErrors = [...result.errors];

  if (options.expectedVersion !== null) {
    const [rootPkgRaw, desktopPkgRaw, cargoTomlText] = await Promise.all([
      readFile("package.json", "utf8"),
      readFile("apps/desktop/package.json", "utf8"),
      readFile("apps/desktop/src-tauri/Cargo.toml", "utf8"),
    ]);
    const versionResult = validateReleaseVersionAlignment({
      expectedVersion: options.expectedVersion,
      rootPackageVersion: JSON.parse(rootPkgRaw).version,
      desktopPackageVersion: JSON.parse(desktopPkgRaw).version,
      tauriConfigVersion: tauriConfig.version,
      cargoTomlText,
    });
    allErrors.push(...versionResult.errors);
  }

  if (allErrors.length > 0) {
    console.error("Release signing preflight failed:");
    for (const error of allErrors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }

  const { updater, windows, macos } = result.summary;
  console.log(
    `Release signing preflight passed (mode=${result.mode}):\n` +
      `  - Tauri Ed25519 updater signing: ${updater.enabled ? "enabled" : "disabled"} (pubkey valid=${updater.pubkeyValid})\n` +
      `  - Windows Authenticode signing: ${windows.mode}${windows.provider ? ` (${windows.provider})` : ""}\n` +
      `  - macOS Developer ID signing & notarization: ${macos.mode}${macos.notarizationProvider ? ` (${macos.notarizationProvider})` : ""}`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await runCli();
}
