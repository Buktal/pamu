/**
 * Unit tests for desktop packaging, signing preflight, update manifest generation,
 * and release workflow invariants under `scripts/release/` and `.github/`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildUpdateManifest,
  REQUIRED_PLATFORMS,
  verifyMinisignArtifact,
  writeUpdateManifest,
} from "#scripts/release/build-update-manifest.mjs";
import {
  parseExplicitBooleanFlag,
  validateReleaseSigning,
  validateReleaseVersionAlignment,
  validateTauriPubkey,
} from "#scripts/release/check-release-signing.mjs";
import {
  collectDesktopPackage,
  parseBundleFormats,
} from "#scripts/release/collect-desktop-package.mjs";
import { isValidSemVer } from "#scripts/release/release-utils.mjs";
import {
  generateTestMinisignKeypair,
  seedFourPlatformArtifacts,
  signMinisignPayload,
  signMinisignPayloadBox,
} from "./minisign-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const REPO_TAURI_CONFIG_PATH = join(
  REPO_ROOT,
  "apps",
  "desktop",
  "src-tauri",
  "tauri.conf.json",
);
const REPO_TAURI_CONFIG = JSON.parse(
  readFileSync(REPO_TAURI_CONFIG_PATH, "utf8"),
);

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Writes a fixture file and returns its SHA-256 hex digest.
function writeFixture(path: string, content: string | Buffer): string {
  writeFileSync(path, content);
  return createHash("sha256").update(content).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("collect-desktop-package.mjs", () => {
  test("collects Ubuntu .deb and .AppImage together with combined SHA256SUMS and metadata", async () => {
    const root = makeTempDir("pamu-collect-ubuntu-");
    const target = "x86_64-unknown-linux-gnu";
    const debDir = join(root, "target", target, "release", "bundle", "deb");
    const appImageDir = join(
      root,
      "target",
      target,
      "release",
      "bundle",
      "appimage",
    );
    const configPath = join(root, "tauri.conf.json");
    const destination = join(root, "desktop-package");

    mkdirSync(debDir, { recursive: true });
    mkdirSync(appImageDir, { recursive: true });

    writeFileSync(
      configPath,
      JSON.stringify({
        productName: "Pamu",
        identifier: "win.buktal.pamu",
        version: "0.1.0",
      }),
    );

    const debName = "Pamu_0.1.0_amd64.deb";
    const appImageName = "Pamu_0.1.0_amd64.AppImage";
    const debHash = writeFixture(join(debDir, debName), "synthetic-deb-bytes");
    const appImageHash = writeFixture(
      join(appImageDir, appImageName),
      Buffer.concat([
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
        Buffer.from("appimage"),
      ]),
    );
    // Updater sidecar signature must not trigger duplicate artifact errors.
    writeFixture(join(appImageDir, `${appImageName}.sig`), "sig-payload");

    const metadata = await collectDesktopPackage({
      target,
      formats: parseBundleFormats("deb,appimage"),
      revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
      cargoTargetDir: join(root, "target"),
      tauriConfigPath: configPath,
      destination,
    });

    expect(metadata.artifact).toBe(debName);
    expect(metadata.sha256).toBe(debHash);
    expect(metadata.artifacts).toEqual([
      {
        format: "deb",
        artifact: debName,
        bytes: Buffer.byteLength("synthetic-deb-bytes"),
        sha256: debHash,
      },
      {
        format: "appimage",
        artifact: appImageName,
        bytes: 12,
        sha256: appImageHash,
      },
    ]);

    const sums = readFileSync(join(destination, "SHA256SUMS"), "utf8");
    expect(sums).toBe(
      `${debHash}  ${debName}\n${appImageHash}  ${appImageName}\n`,
    );

    const buildJson = JSON.parse(
      readFileSync(join(destination, "build.json"), "utf8"),
    );
    expect(buildJson.artifact).toBe(debName);
    expect(buildJson.artifacts).toHaveLength(2);
    expect(readFileSync(join(destination, debName), "utf8")).toBe(
      "synthetic-deb-bytes",
    );
    expect(
      readFileSync(join(destination, appImageName)).subarray(0, 4),
    ).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  });

  test("fails closed when a requested bundle format is missing or duplicated", async () => {
    const root = makeTempDir("pamu-collect-fail-");
    const target = "x86_64-unknown-linux-gnu";
    const debDir = join(root, "target", target, "release", "bundle", "deb");
    const appImageDir = join(
      root,
      "target",
      target,
      "release",
      "bundle",
      "appimage",
    );
    const configPath = join(root, "tauri.conf.json");

    mkdirSync(debDir, { recursive: true });
    mkdirSync(appImageDir, { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        productName: "Pamu",
        identifier: "win.buktal.pamu",
        version: "0.1.0",
      }),
    );
    writeFixture(join(debDir, "Pamu_0.1.0_amd64.deb"), "deb");

    await expect(
      collectDesktopPackage({
        target,
        formats: parseBundleFormats("deb,appimage"),
        revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
        cargoTargetDir: join(root, "target"),
        tauriConfigPath: configPath,
        destination: join(root, "out-missing"),
      }),
    ).rejects.toThrow(/Expected one \.AppImage installer/);

    writeFixture(join(appImageDir, "Pamu_0.1.0_amd64.AppImage"), "a");
    writeFixture(join(appImageDir, "Pamu_0.2.0_amd64.AppImage"), "b");

    await expect(
      collectDesktopPackage({
        target,
        formats: parseBundleFormats("deb,appimage"),
        revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
        cargoTargetDir: join(root, "target"),
        tauriConfigPath: configPath,
        destination: join(root, "out-dup"),
      }),
    ).rejects.toThrow(/Expected one \.AppImage installer.*found 2/);

    expect(() => parseBundleFormats("deb,unknown")).toThrow(
      /Unsupported bundle format/,
    );
    expect(() => parseBundleFormats("deb,deb")).toThrow(
      /Duplicate bundle format/,
    );
    expect(() => parseBundleFormats("")).toThrow(
      /Expected at least one bundle format/,
    );
    await expect(
      collectDesktopPackage({
        target: "",
        formats: ["nsis"],
        revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
      }),
    ).rejects.toThrow(/Expected a Rust target/);
  });

  test("collects single-format Windows NSIS installer cleanly at exact count 1", async () => {
    const root = makeTempDir("pamu-collect-win-");
    const target = "x86_64-pc-windows-msvc";
    const nsisDir = join(root, "target", target, "release", "bundle", "nsis");
    const configPath = join(root, "tauri.conf.json");
    const destination = join(root, "desktop-package");
    mkdirSync(nsisDir, { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        productName: "Pamu",
        identifier: "win.buktal.pamu",
        version: "0.1.0",
      }),
    );
    const exeName = "Pamu_0.1.0_x64-setup.exe";
    const exeHash = writeFixture(join(nsisDir, exeName), "nsis-binary");
    writeFixture(join(nsisDir, `${exeName}.sig`), "sidecar-sig");

    const meta = await collectDesktopPackage({
      target,
      formats: parseBundleFormats("nsis"),
      revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
      cargoTargetDir: join(root, "target"),
      tauriConfigPath: configPath,
      destination,
    });
    expect(meta.artifact).toBe(exeName);
    expect(meta.sha256).toBe(exeHash);
    expect(meta.artifacts).toHaveLength(1);
  });
});

describe("check-release-signing.mjs", () => {
  const validPubkey: string = REPO_TAURI_CONFIG.plugins.updater.pubkey;
  const baseReleaseEnv = {
    TAURI_SIGNING_PRIVATE_KEY:
      "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIGVuY3J5cHRlZCBzZWNyZXQga2V5",
  };

  test("validates minisign public key structure and rejects malformed or wrong-length keys", () => {
    expect(validateTauriPubkey(validPubkey).valid).toBe(true);
    expect(validateTauriPubkey("").valid).toBe(false);
    expect(validateTauriPubkey("not-base64!!!").valid).toBe(false);
    expect(
      validateTauriPubkey(
        Buffer.from("plain text without header", "utf8").toString("base64"),
      ).valid,
    ).toBe(false);

    // Exact 42-byte Ed25519 minisign pubkey passes; 41-byte or 43-byte keys fail closed.
    const makeKeyOfLen = (len: number): string => {
      const raw = Buffer.alloc(len, 0x22);
      raw[0] = 0x45; // 'E'
      raw[1] = 0x64; // 'd'
      const block = `untrusted comment: minisign public key\n${raw.toString("base64")}\n`;
      return Buffer.from(block, "utf8").toString("base64");
    };
    expect(validateTauriPubkey(makeKeyOfLen(42)).valid).toBe(true);
    expect(validateTauriPubkey(makeKeyOfLen(41)).valid).toBe(false);
    expect(validateTauriPubkey(makeKeyOfLen(43)).valid).toBe(false);
  });

  test("allows preview mode without TAURI_SIGNING_PRIVATE_KEY and rejects unknown modes", () => {
    const previewOk = validateReleaseSigning({
      mode: "preview",
      env: {},
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(previewOk.ok).toBe(true);
    expect(previewOk.summary.updater.enabled).toBe(false);

    const invalidMode = validateReleaseSigning({
      mode: "nightly",
      env: baseReleaseEnv,
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(invalidMode.ok).toBe(false);
    expect(
      invalidMode.errors.some((e) => e.includes("Invalid signing check mode")),
    ).toBe(true);
  });

  test("fails closed in release mode when TAURI_SIGNING_PRIVATE_KEY or pubkey is missing", () => {
    const missingKey = validateReleaseSigning({
      mode: "release",
      env: {},
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(missingKey.ok).toBe(false);
    expect(
      missingKey.errors.some((e) => e.includes("TAURI_SIGNING_PRIVATE_KEY")),
    ).toBe(true);

    const missingPubkey = validateReleaseSigning({
      mode: "release",
      env: baseReleaseEnv,
      tauriConfig: { plugins: { updater: { pubkey: "" } } },
    });
    expect(missingPubkey.ok).toBe(false);
    expect(
      missingPubkey.errors.some((e) => e.includes("plugins.updater.pubkey")),
    ).toBe(true);
  });

  test("allows unsigned OS preview mode when Windows and macOS flags are unset or 0", () => {
    const result = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "0",
        PAMU_ENABLE_MAC_SIGN: "",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary.updater.enabled).toBe(true);
    expect(result.summary.windows).toEqual({
      enabled: false,
      mode: "unsigned-preview",
      provider: null,
    });
    expect(result.summary.macos).toEqual({
      enabled: false,
      mode: "unsigned-preview",
      notarizationProvider: null,
    });
  });

  test("rejects ambiguous boolean flag values fail-closed", () => {
    for (const bad of ["true", "false", "yes", "no", "2", "on"]) {
      expect(() =>
        parseExplicitBooleanFlag(
          { PAMU_ENABLE_WINDOWS_SIGN: bad },
          "PAMU_ENABLE_WINDOWS_SIGN",
        ),
      ).toThrow(/Invalid value/);
    }

    const result = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "true",
        PAMU_ENABLE_MAC_SIGN: "yes",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes("PAMU_ENABLE_WINDOWS_SIGN")),
    ).toBe(true);
    expect(result.errors.some((e) => e.includes("PAMU_ENABLE_MAC_SIGN"))).toBe(
      true,
    );
  });

  test("enforces Windows Authenticode credentials when PAMU_ENABLE_WINDOWS_SIGN=1", () => {
    const missing = validateReleaseSigning({
      mode: "release",
      env: { ...baseReleaseEnv, PAMU_ENABLE_WINDOWS_SIGN: "1" },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(missing.ok).toBe(false);
    expect(
      missing.errors.some((e) => e.includes("PAMU_ENABLE_WINDOWS_SIGN=1")),
    ).toBe(true);

    const partialPfx = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "1",
        WINDOWS_CERTIFICATE: "base64-pfx",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(partialPfx.ok).toBe(false);

    const completePfx = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "1",
        WINDOWS_CERTIFICATE: "base64-pfx",
        WINDOWS_CERTIFICATE_PASSWORD: "secret",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(completePfx.ok).toBe(true);
    expect(completePfx.summary.windows).toEqual({
      enabled: true,
      mode: "signed",
      provider: "pfx",
    });

    const completeThumbprint = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "1",
        WINDOWS_CERT_THUMBPRINT: "ABCDEF1234567890",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(completeThumbprint.ok).toBe(true);
    expect(completeThumbprint.summary.windows.provider).toBe("thumbprint");

    const partialAzure = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "1",
        AZURE_TENANT_ID: "t",
        AZURE_CLIENT_ID: "c",
        AZURE_CLIENT_SECRET: "s",
        AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
        AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "pamu-acct",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(partialAzure.ok).toBe(false);

    const completeAzure = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_WINDOWS_SIGN: "1",
        AZURE_TENANT_ID: "t",
        AZURE_CLIENT_ID: "c",
        AZURE_CLIENT_SECRET: "s",
        AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
        AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "pamu-acct",
        AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "pamu-profile",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(completeAzure.ok).toBe(true);
    expect(completeAzure.summary.windows.provider).toBe(
      "azure-trusted-signing",
    );
  });

  test("enforces macOS signing and notarization credentials when PAMU_ENABLE_MAC_SIGN=1", () => {
    const missingAll = validateReleaseSigning({
      mode: "release",
      env: { ...baseReleaseEnv, PAMU_ENABLE_MAC_SIGN: "1" },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(missingAll.ok).toBe(false);
    expect(missingAll.errors.some((e) => e.includes("APPLE_CERTIFICATE"))).toBe(
      true,
    );

    const certOnly = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_MAC_SIGN: "1",
        APPLE_CERTIFICATE: "base64-p12",
        APPLE_CERTIFICATE_PASSWORD: "pass",
        APPLE_SIGNING_IDENTITY: "Developer ID Application: Buktal (TEAM123456)",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(certOnly.ok).toBe(false);
    expect(certOnly.errors.some((e) => e.includes("notarization"))).toBe(true);

    const withAscApi = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_MAC_SIGN: "1",
        APPLE_CERTIFICATE: "base64-p12",
        APPLE_CERTIFICATE_PASSWORD: "pass",
        APPLE_SIGNING_IDENTITY: "Developer ID Application: Buktal (TEAM123456)",
        APPLE_API_KEY: "-----BEGIN PRIVATE KEY-----",
        APPLE_API_KEY_ID: "KEY1234567",
        APPLE_API_ISSUER: "00000000-0000-0000-0000-000000000000",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(withAscApi.ok).toBe(true);
    expect(withAscApi.summary.macos).toEqual({
      enabled: true,
      mode: "signed-and-notarized",
      notarizationProvider: "app-store-connect-api",
    });

    const withAppleId = validateReleaseSigning({
      mode: "release",
      env: {
        ...baseReleaseEnv,
        PAMU_ENABLE_MAC_SIGN: "1",
        APPLE_CERTIFICATE: "base64-p12",
        APPLE_CERTIFICATE_PASSWORD: "pass",
        APPLE_SIGNING_IDENTITY: "Developer ID Application: Buktal (TEAM123456)",
        APPLE_ID: "release@buktal.win",
        APPLE_PASSWORD: "app-specific-password",
        APPLE_TEAM_ID: "TEAM123456",
      },
      tauriConfig: REPO_TAURI_CONFIG,
    });
    expect(withAppleId.ok).toBe(true);
    expect(withAppleId.summary.macos.notarizationProvider).toBe("apple-id");
  });

  test("validates version alignment across workspace manifests and CLI exit codes", () => {
    const aligned = validateReleaseVersionAlignment({
      expectedVersion: "0.1.0",
      rootPackageVersion: "0.1.0",
      desktopPackageVersion: "0.1.0",
      tauriConfigVersion: "0.1.0",
      cargoTomlText: '[package]\nname = "pamu"\nversion = "0.1.0"\n',
    });
    expect(aligned.ok).toBe(true);

    const mismatched = validateReleaseVersionAlignment({
      expectedVersion: "0.2.0",
      rootPackageVersion: "0.1.0",
      desktopPackageVersion: "0.2.0",
      tauriConfigVersion: "0.2.0",
      cargoTomlText: '[package]\nname = "pamu"\nversion = "0.1.0"\n',
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.errors).toHaveLength(2);

    const outOfOrderCargoToml = validateReleaseVersionAlignment({
      expectedVersion: "0.2.0",
      rootPackageVersion: "0.2.0",
      desktopPackageVersion: "0.2.0",
      tauriConfigVersion: "0.2.0",
      cargoTomlText: [
        "[workspace.package]",
        'version = "9.9.9"',
        "",
        "[dependencies]",
        'serde = "1"',
        "",
        "[package]",
        'name = "pamu"',
        'version = "0.2.0" # inline TOML comment',
        "",
      ].join("\n"),
    });
    expect(outOfOrderCargoToml.ok).toBe(true);

    expect(isValidSemVer("0.1.0")).toBe(true);
    expect(isValidSemVer("0.2.0-preview.1")).toBe(true);
    expect(isValidSemVer("1.0.0+build.42")).toBe(true);
    expect(isValidSemVer("v0.1.0")).toBe(false);
    expect(isValidSemVer("=0.1.0")).toBe(false);
    expect(isValidSemVer(" 0.1.0 ")).toBe(false);
    expect(isValidSemVer("01.0.0")).toBe(false);
    expect(isValidSemVer("0.1")).toBe(false);

    const cliFail = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "check-release-signing.mjs"),
        "--mode",
        "release",
      ],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      },
    );
    expect(cliFail.status).toBe(1);
    expect(cliFail.stderr).toContain("TAURI_SIGNING_PRIVATE_KEY");

    const cliPass = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "check-release-signing.mjs"),
        "--mode",
        "release",
        "--expected-version",
        REPO_TAURI_CONFIG.version,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          TAURI_SIGNING_PRIVATE_KEY: baseReleaseEnv.TAURI_SIGNING_PRIVATE_KEY,
        },
        encoding: "utf8",
      },
    );
    expect(cliPass.status).toBe(0);
    expect(cliPass.stdout).toContain("unsigned-preview");
  });
});

describe("build-update-manifest.mjs", () => {
  const baseUrl = "https://github.com/Buktal/pamu/releases/download/v0.2.0";
  const pubDate = "2026-11-28T00:00:00Z";

  test("generates deterministic Tauri v2 latest.json for all four required platforms", async () => {
    const root = makeTempDir("pamu-manifest-ok-");
    const { keypair, artifacts: seeded } = seedFourPlatformArtifacts(root);

    const first = await buildUpdateManifest({
      version: "0.2.0",
      notes: "## Highlights\n- Added diagnostics bundle and signed updater.",
      pubDate,
      baseUrl: `${baseUrl}/`,
      artifactsDir: root,
      pubkey: keypair.tauriPubkey,
    });
    const second = await buildUpdateManifest({
      version: "0.2.0",
      notes: "## Highlights\n- Added diagnostics bundle and signed updater.",
      pubDate,
      baseUrl,
      artifactsDir: root,
      pubkey: keypair.tauriPubkey,
    });

    expect(first.json).toBe(second.json);
    expect(Object.keys(first.manifest.platforms)).toEqual([
      ...REQUIRED_PLATFORMS,
    ]);
    expect(first.manifest.version).toBe("0.2.0");
    expect(first.manifest.pub_date).toBe(pubDate);

    for (const platform of REQUIRED_PLATFORMS) {
      expect(first.manifest.platforms[platform]).toEqual({
        signature: seeded[platform].sig,
        url: `${baseUrl}/${seeded[platform].file}`,
      });
    }

    const outPath = join(root, "out", "latest.json");
    const sumsPath = join(root, "out", "SHA256SUMS");
    await writeUpdateManifest({
      version: "0.2.0",
      notes: "Release 0.2.0",
      pubDate,
      baseUrl,
      artifactsDir: root,
      outputPath: outPath,
      checksumsOutputPath: sumsPath,
      pubkey: keypair.tauriPubkey,
    });

    const parsed = JSON.parse(readFileSync(outPath, "utf8"));
    expect(parsed.version).toBe("0.2.0");
    expect(Object.keys(parsed.platforms)).toHaveLength(4);
    const sumsText = readFileSync(sumsPath, "utf8");
    for (const platform of REQUIRED_PLATFORMS) {
      expect(sumsText).toContain(
        `${seeded[platform].sha256}  ${seeded[platform].file}`,
      );
    }
  });

  test("fails closed on missing platform, missing or forged .sig, wrong pubkey, tampering, duplicate artifact, or checksum mismatch", async () => {
    const missingPlatformDir = makeTempDir("pamu-manifest-missing-platform-");
    const { keypair: missingPlatformKey } =
      seedFourPlatformArtifacts(missingPlatformDir);
    rmSync(join(missingPlatformDir, "linux-x86_64"), {
      recursive: true,
      force: true,
    });

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: missingPlatformDir,
        pubkey: missingPlatformKey.tauriPubkey,
      }),
    ).rejects.toThrow(/linux-x86_64/);

    const missingSigDir = makeTempDir("pamu-manifest-missing-sig-");
    const { keypair: missingSigKey, artifacts: seededSig } =
      seedFourPlatformArtifacts(missingSigDir);
    rmSync(
      join(
        missingSigDir,
        "windows-x86_64",
        `${seededSig["windows-x86_64"].file}.sig`,
      ),
    );

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: missingSigDir,
        pubkey: missingSigKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Missing signature file/);

    const emptySigDir = makeTempDir("pamu-manifest-empty-sig-");
    const { keypair: emptySigKey, artifacts: seededEmpty } =
      seedFourPlatformArtifacts(emptySigDir);
    writeFileSync(
      join(
        emptySigDir,
        "darwin-aarch64",
        `${seededEmpty["darwin-aarch64"].file}.sig`,
      ),
      "   \n",
    );

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: emptySigDir,
        pubkey: emptySigKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Invalid minisign signature/);

    // Forged 74-byte header signature must fail cryptographic Ed25519 verification.
    const forgedDir = makeTempDir("pamu-manifest-forged-sig-");
    const { keypair: forgedKey, artifacts: seededForged } =
      seedFourPlatformArtifacts(forgedDir);
    const fakeHeader = Buffer.alloc(74, 0xab);
    fakeHeader[0] = 0x45;
    fakeHeader[1] = 0x44;
    const forgedBox = Buffer.from(
      [
        "untrusted comment: forged",
        fakeHeader.toString("base64"),
        "trusted comment: forged",
        Buffer.alloc(64, 0xcd).toString("base64"),
      ].join("\n"),
      "utf8",
    ).toString("base64");
    writeFileSync(
      join(
        forgedDir,
        "linux-x86_64",
        `${seededForged["linux-x86_64"].file}.sig`,
      ),
      `${forgedBox}\n`,
    );
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: forgedDir,
        pubkey: forgedKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Invalid minisign signature/);

    // Tampering with 1 byte of the artifact must fail verification even if SHA256SUMS is updated.
    const tamperedDir = makeTempDir("pamu-manifest-tampered-");
    const { keypair: tamperedKey, artifacts: seededTampered } =
      seedFourPlatformArtifacts(tamperedDir);
    const tamperedFile = join(
      tamperedDir,
      "windows-x86_64",
      seededTampered["windows-x86_64"].file,
    );
    const tamperedHash = writeFixture(tamperedFile, "win-installer-byteS");
    writeFileSync(
      join(tamperedDir, "windows-x86_64", "SHA256SUMS"),
      `${tamperedHash}  ${seededTampered["windows-x86_64"].file}\n`,
    );
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: tamperedDir,
        pubkey: tamperedKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Invalid minisign signature/);

    // Wrong public key must fail cryptographic verification.
    const wrongKeyDir = makeTempDir("pamu-manifest-wrong-key-");
    seedFourPlatformArtifacts(wrongKeyDir);
    const otherKey = generateTestMinisignKeypair("9999999999999999");
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: wrongKeyDir,
        pubkey: otherKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Invalid minisign signature/);

    const duplicateDir = makeTempDir("pamu-manifest-dup-");
    const { keypair: dupKey } = seedFourPlatformArtifacts(duplicateDir);
    writeFixture(
      join(duplicateDir, "linux-x86_64", "Pamu_0.2.1_amd64.AppImage"),
      "dup",
    );

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: duplicateDir,
        pubkey: dupKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Expected exactly one .*AppImage.*found 2/);

    const badChecksumDir = makeTempDir("pamu-manifest-bad-sha-");
    const { keypair: badShaKey, artifacts: seededBadSha } =
      seedFourPlatformArtifacts(badChecksumDir);
    writeFileSync(
      join(badChecksumDir, "windows-x86_64", "SHA256SUMS"),
      `${"0".repeat(64)}  ${seededBadSha["windows-x86_64"].file}\n`,
    );

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: badChecksumDir,
        pubkey: badShaKey.tauriPubkey,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  test("fails closed on colliding asset filenames, invalid SemVer, invalid pub_date, or non-HTTPS URLs", async () => {
    const collidingDir = makeTempDir("pamu-manifest-collide-");
    const { keypair: collideKey } = seedFourPlatformArtifacts(collidingDir);
    // Overwrite both macOS platform dirs with identical tarball name to simulate un-suffixed collision.
    for (const platform of ["darwin-aarch64", "darwin-x86_64"]) {
      const dir = join(collidingDir, platform);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      const payload = `${platform}-bytes`;
      writeFixture(join(dir, "Pamu.app.tar.gz"), payload);
      writeFileSync(
        join(dir, "Pamu.app.tar.gz.sig"),
        `${signMinisignPayload(collideKey, payload, "Pamu.app.tar.gz")}\n`,
      );
    }

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: collidingDir,
        pubkey: collideKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Duplicate release asset filename/);

    const validDir = makeTempDir("pamu-manifest-meta-");
    const { keypair: validKey } = seedFourPlatformArtifacts(validDir);

    await expect(
      buildUpdateManifest({
        version: "v0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: validDir,
        pubkey: validKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Invalid SemVer/);

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate: "2026-11-28",
        baseUrl,
        artifactsDir: validDir,
        pubkey: validKey.tauriPubkey,
      }),
    ).rejects.toThrow(/ISO-8601/);

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl: "http://github.com/Buktal/pamu/releases/download/v0.2.0",
        artifactsDir: validDir,
        pubkey: validKey.tauriPubkey,
      }),
    ).rejects.toThrow(/HTTPS/);

    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl:
          "https://user:pass@github.com/Buktal/pamu/releases/download/v0.2.0",
        artifactsDir: validDir,
        pubkey: validKey.tauriPubkey,
      }),
    ).rejects.toThrow(/embedded credentials/);

    // Prerelease SemVer and millisecond UTC ISO-8601 timestamps are accepted cleanly.
    const prerelease = await buildUpdateManifest({
      version: "0.2.0-preview.1",
      notes: "Early Preview",
      pubDate: "2026-11-28T00:00:00.000Z",
      baseUrl,
      artifactsDir: validDir,
      pubkey: validKey.tauriPubkey,
    });
    expect(prerelease.manifest.version).toBe("0.2.0-preview.1");
    expect(prerelease.manifest.pub_date).toBe("2026-11-28T00:00:00.000Z");

    // Zero-byte (truncated/interrupted) artifact fails closed.
    const zeroByteDir = makeTempDir("pamu-manifest-zero-byte-");
    const { keypair: zeroKey, artifacts: seededZero } =
      seedFourPlatformArtifacts(zeroByteDir);
    writeFileSync(
      join(zeroByteDir, "linux-x86_64", seededZero["linux-x86_64"].file),
      "",
    );
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: zeroByteDir,
        pubkey: zeroKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Updater artifact is empty/);

    // Malformed SHA256SUMS line fails closed.
    const badSumsDir = makeTempDir("pamu-manifest-bad-sums-");
    const { keypair: badSumsKey } = seedFourPlatformArtifacts(badSumsDir);
    writeFileSync(
      join(badSumsDir, "windows-x86_64", "SHA256SUMS"),
      "not-a-valid-sha256-line\n",
    );
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: badSumsDir,
        pubkey: badSumsKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Malformed SHA256SUMS/);

    // SHA256SUMS omitting the platform updater artifact must fail closed.
    const missingEntryDir = makeTempDir("pamu-manifest-missing-sum-");
    const { keypair: missingEntryKey, artifacts: seededMissingSum } =
      seedFourPlatformArtifacts(missingEntryDir);
    writeFileSync(
      join(missingEntryDir, "windows-x86_64", "SHA256SUMS"),
      `${"a".repeat(64)}  Pamu_0.2.0_x64-other.exe\n`,
    );
    expect(seededMissingSum["windows-x86_64"].file).toBeTruthy();
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: missingEntryDir,
        pubkey: missingEntryKey.tauriPubkey,
      }),
    ).rejects.toThrow(/Missing SHA256SUMS entry/);

    const badSigPath = join(validDir, "invalid.sig");
    writeFileSync(badSigPath, "not-a-signature\n");
    expect(() =>
      verifyMinisignArtifact({
        artifactPath: join(
          validDir,
          "linux-x86_64",
          "Pamu_0.2.0_amd64.AppImage",
        ),
        sigPath: badSigPath,
        pubkey: validKey.tauriPubkey,
      }),
    ).toThrow(/Invalid minisign signature/);

    // Plaintext 4-line minisign .sig (without Tauri's base64 wrapper) must fail closed in manifest builder.
    const plaintextSigDir = makeTempDir("pamu-manifest-plaintext-sig-");
    const { keypair: plaintextKey, artifacts: seededPlaintext } =
      seedFourPlatformArtifacts(plaintextSigDir);
    const plaintextBox = signMinisignPayloadBox(
      plaintextKey,
      "linux-appimage-bytes",
      seededPlaintext["linux-x86_64"].file,
    );
    writeFileSync(
      join(
        plaintextSigDir,
        "linux-x86_64",
        `${seededPlaintext["linux-x86_64"].file}.sig`,
      ),
      `${plaintextBox}\n`,
      "utf8",
    );
    await expect(
      buildUpdateManifest({
        version: "0.2.0",
        notes: "",
        pubDate,
        baseUrl,
        artifactsDir: plaintextSigDir,
        pubkey: plaintextKey.tauriPubkey,
      }),
    ).rejects.toThrow(/plaintext minisign \.sig is not accepted/i);

    // Explicit PAMU_XTASK_BIN pointing to a nonexistent binary must fail closed immediately.
    const missingBinRun = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "build-update-manifest.mjs"),
        "--version",
        "0.2.0",
        "--pub-date",
        pubDate,
        "--base-url",
        baseUrl,
        "--artifacts-dir",
        validDir,
        "--output",
        join(validDir, "never-written.json"),
        "--pubkey",
        validKey.tauriPubkey,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PAMU_XTASK_BIN: join(validDir, "nonexistent-xtask-bin"),
        },
      },
    );
    expect(missingBinRun.status).not.toBe(0);
    expect(missingBinRun.stderr).toContain("PAMU_XTASK_BIN");
  });

  test("CLI generates latest.json consuming git-cliff release-notes.md for 0.1.0", () => {
    const root = makeTempDir("pamu-release-notes-manifest-");
    const artifactsDir = join(root, "artifacts");
    const { keypair } = seedFourPlatformArtifacts(artifactsDir, {
      version: "0.1.0",
    });
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Pamu Test",
      GIT_AUTHOR_EMAIL: "test@pamu.local",
      GIT_COMMITTER_NAME: "Pamu Test",
      GIT_COMMITTER_EMAIL: "test@pamu.local",
    };
    const runGit = (args: string[]) => {
      const res = spawnSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: gitEnv,
      });
      expect(res.status).toBe(0);
    };
    runGit(["init", "-b", "main"]);
    runGit(["commit", "--allow-empty", "-m", "feat: add structured notes"]);
    runGit([
      "tag",
      "-a",
      "v0.1.0",
      "-m",
      "Early Preview release highlights.\n\n- Built-in support for five Providers.",
    ]);

    const notesPath = join(root, "release-notes.md");
    const manifestPath = join(root, "latest.json");
    const cliffRun = spawnSync(
      "git-cliff",
      [
        "--config",
        join(REPO_ROOT, ".config", "cliff.toml"),
        "--repository",
        repo,
        "--tag-pattern",
        "^v0\\.1\\.0$",
        "--latest",
        "--output",
        notesPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(cliffRun.status).toBe(0);

    const generatedNotes = readFileSync(notesPath, "utf8");
    const manifestRun = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "build-update-manifest.mjs"),
        "--version",
        "0.1.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.1.0",
        "--artifacts-dir",
        artifactsDir,
        "--output",
        manifestPath,
        "--pubkey",
        keypair.tauriPubkey,
        "--notes-file",
        notesPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(manifestRun.status).toBe(0);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.notes).toBe(generatedNotes);
    expect(Object.keys(manifest.platforms)).toEqual([...REQUIRED_PLATFORMS]);
  });

  test("CLI entrypoint writes validated latest.json and SHA256SUMS", () => {
    const root = makeTempDir("pamu-manifest-cli-");
    const { keypair } = seedFourPlatformArtifacts(root);
    const outPath = join(root, "dist", "latest.json");
    const sumsPath = join(root, "dist", "SHA256SUMS");

    const run = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "build-update-manifest.mjs"),
        "--version",
        "0.2.0",
        "--pub-date",
        pubDate,
        "--base-url",
        baseUrl,
        "--artifacts-dir",
        root,
        "--output",
        outPath,
        "--checksums-output",
        sumsPath,
        "--pubkey",
        keypair.tauriPubkey,
        "--notes",
        "CLI test release",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );

    expect(run.status).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(existsSync(sumsPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(outPath, "utf8"));
    expect(manifest.notes).toBe("CLI test release");
    expect(Object.keys(manifest.platforms)).toEqual([...REQUIRED_PLATFORMS]);
  });
});

describe("workflows, packaging config, and release docs invariants", () => {
  test("Ubuntu config, deps script, and smoke script support dual .deb + .AppImage distribution", () => {
    const linuxConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.linux.conf.json",
        ),
        "utf8",
      ),
    );
    expect(linuxConf.bundle.targets).toEqual(["deb", "appimage"]);

    const depsScript = readFileSync(
      join(
        REPO_ROOT,
        "scripts",
        "release",
        "install-ubuntu-build-dependencies.sh",
      ),
      "utf8",
    );
    expect(depsScript).toContain("clang");
    expect(depsScript).toContain("mold");
    expect(depsScript).toContain("patchelf");
    expect(depsScript).toContain("xdg-utils");

    const smokeScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "smoke-ubuntu-package.sh"),
      "utf8",
    );
    expect(smokeScript).toContain(".AppImage");
    expect(smokeScript).toContain("7f454c46");
  });

  test("macOS config enables both .app and .dmg targets so Tauri emits updater tarballs and signatures", () => {
    const macosConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.macos.conf.json",
        ),
        "utf8",
      ),
    );
    expect(macosConf.bundle.targets).toEqual(["app", "dmg"]);
  });

  test("release.yml, workflows, and local composite actions pin all external Actions by commit SHA and reference existing scripts", () => {
    const pinnedActionPattern =
      /^\s*-?\s*uses:\s*([^@\s]+)@([0-9a-f]{40})(?:\s+#.*)?$/;
    const localActionPattern =
      /^\s*-?\s*uses:\s*(\.\/\.github\/actions\/[A-Za-z0-9._-]+)(?:\s+#.*)?$/;
    const scriptRefPattern =
      /scripts\/release\/[A-Za-z0-9._/-]+\.(?:sh|ps1|mjs)\b/g;

    const assertUsesLineValid = (line: string) => {
      const localMatch = line.match(localActionPattern);
      if (localMatch) {
        const actionDir = join(REPO_ROOT, localMatch[1]);
        expect(
          existsSync(join(actionDir, "action.yml")) ||
            existsSync(join(actionDir, "action.yaml")),
        ).toBe(true);
        return;
      }
      expect(pinnedActionPattern.test(line)).toBe(true);
    };

    for (const workflowName of [
      "ci.yml",
      "ci-image.yml",
      "desktop-packages.yml",
      "release.yml",
    ]) {
      const workflowPath = join(
        REPO_ROOT,
        ".github",
        "workflows",
        workflowName,
      );
      const content = readFileSync(workflowPath, "utf8");
      const parsed = Bun.YAML.parse(content) as {
        name?: string;
        jobs?: Record<string, unknown>;
      };
      expect(typeof parsed.name).toBe("string");
      expect(Object.keys(parsed.jobs ?? {}).length).toBeGreaterThan(0);

      const usesLines = content
        .split(/\r?\n/)
        .filter((line) => /^\s*-?\s*uses:\s*/.test(line));
      expect(usesLines.length).toBeGreaterThan(0);

      for (const line of usesLines) {
        assertUsesLineValid(line);
      }

      expect(content).not.toContain(".github/scripts/");
      expect(content).not.toContain("cache-on-failure: true");
      for (const match of content.matchAll(scriptRefPattern)) {
        expect(existsSync(join(REPO_ROOT, match[0]))).toBe(true);
      }
      const jobsMap = (parsed.jobs ?? {}) as Record<
        string,
        { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
      >;
      for (const job of Object.values(jobsMap)) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith("Swatinem/rust-cache@")) {
            expect(step.with?.["cache-on-failure"]).toBe(false);
          }
        }
      }
    }

    // Validate every local composite action under `.github/actions/*/action.yml`.
    const actionsRoot = join(REPO_ROOT, ".github", "actions");
    expect(existsSync(actionsRoot)).toBe(true);
    const actionDirs = readdirSync(actionsRoot, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory(),
    );
    expect(actionDirs.length).toBeGreaterThan(0);
    for (const dirEntry of actionDirs) {
      const actionPath = join(actionsRoot, dirEntry.name, "action.yml");
      expect(existsSync(actionPath)).toBe(true);
      const actionContent = readFileSync(actionPath, "utf8");
      expect(actionContent).not.toContain("cache-on-failure: true");
      const actionUsesLines = actionContent
        .split(/\r?\n/)
        .filter((line) => /^\s*-?\s*uses:\s*/.test(line));
      for (const line of actionUsesLines) {
        assertUsesLineValid(line);
      }
    }

    const releaseWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const readCiScript = (name: string) =>
      readFileSync(join(REPO_ROOT, "scripts", "release", "ci", name), "utf8");
    const preflightScript = readCiScript("preflight-release.sh");
    const winReleaseScript = readCiScript("build-windows-release.ps1");
    const macReleaseScript = readCiScript("build-macos-release.sh");
    const ubuntuReleaseScript = readCiScript("build-ubuntu-release.sh");
    const publishReleaseScript = readCiScript("publish-release.sh");
    const ubuntuSmokeRunner = readCiScript("run-ubuntu-smoke-container.sh");

    expect(releaseWorkflow).toContain("PAMU_ENABLE_WINDOWS_SIGN");
    expect(releaseWorkflow).toContain("PAMU_WINDOWS_PUBLISHER_CN");
    expect(releaseWorkflow).toContain("PAMU_ENABLE_MAC_SIGN");
    expect(releaseWorkflow).toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(releaseWorkflow).toContain("check-release-signing.mjs");
    expect(releaseWorkflow).not.toContain('--notes "Pamu ');
    expect(releaseWorkflow).not.toContain("actions/cache@");
    expect(releaseWorkflow).not.toContain("macos-15-intel");
    expect(releaseWorkflow).not.toContain("tauri-apps/tauri-action");
    expect(winReleaseScript).toContain("Get-AuthenticodeSignature");
    expect(winReleaseScript).toContain("TimeStamperCertificate");
    expect(winReleaseScript).toContain("SignerCertificate.Subject");
    expect(winReleaseScript).toContain(
      "cargo install --locked trusted-signing-cli",
    );
    expect(winReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");
    expect(macReleaseScript).toContain("doctor-macos-release.sh");
    expect(macReleaseScript).toContain("--expected-arch");
    expect(macReleaseScript).toContain("--tarball");
    expect(macReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");
    expect(ubuntuReleaseScript).toContain("src-tauri/tauri.prebuilt.conf.json");
    const prebuiltConf = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "apps",
          "desktop",
          "src-tauri",
          "tauri.prebuilt.conf.json",
        ),
        "utf8",
      ),
    ) as { build?: { beforeBuildCommand?: string } };
    expect(prebuiltConf.build?.beforeBuildCommand).toBe("");
    expect(publishReleaseScript).toContain("build-update-manifest.mjs");
    expect(publishReleaseScript).toContain("--notes-file release-notes.md");
    expect(preflightScript).toContain("/check-runs");
    expect(preflightScript).toContain("CI Gate");
    expect(preflightScript).toContain("success");
    expect(ubuntuSmokeRunner).toContain("smoke-ubuntu-package.sh");
    expect(ubuntuSmokeRunner).toContain("@sha256:");
    expect(ubuntuSmokeRunner).not.toContain("docker build");

    const parsedRelease = Bun.YAML.parse(releaseWorkflow) as {
      jobs: Record<
        string,
        {
          needs?: string | string[];
          permissions?: Record<string, string>;
          defaults?: { run?: { shell?: string } };
          container?: { image?: string; options?: string };
          strategy?: {
            matrix?: {
              include?: Array<{
                platform?: string;
                runner?: string;
                target?: string;
              }>;
            };
          };
          steps?: Array<{
            name?: string;
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(parsedRelease.jobs.preflight?.permissions?.checks).toBe("read");
    expect(parsedRelease.jobs["build-frontend-assets"]).toBeDefined();
    expect(
      parsedRelease.jobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "false",
      ),
    ).toBe(true);
    const buildAssetsAction = Bun.YAML.parse(
      readFileSync(
        join(
          REPO_ROOT,
          ".github",
          "actions",
          "build-frontend-assets",
          "action.yml",
        ),
        "utf8",
      ),
    ) as {
      runs?: {
        steps?: Array<{
          uses?: string;
          run?: string;
          with?: Record<string, unknown>;
        }>;
      };
    };
    expect(
      buildAssetsAction.runs?.steps?.some(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.["include-hidden-files"] === true,
      ),
    ).toBe(true);
    expect(
      buildAssetsAction.runs?.steps?.some((step) =>
        step.run?.includes("bun install --frozen-lockfile"),
      ),
    ).toBe(true);
    for (const jobId of ["preflight", "build", "build-ubuntu", "publish"]) {
      const job = parsedRelease.jobs[jobId];
      expect(
        job?.steps?.some((step) =>
          step.run?.includes("bun install --frozen-lockfile"),
        ),
      ).toBe(true);
      for (const step of job?.steps ?? []) {
        if (step.uses?.startsWith("jdx/mise-action@")) {
          expect(step.with?.cache).toBe(false);
        }
      }
    }
    const releaseUbuntu = parsedRelease.jobs["build-ubuntu"];
    expect(releaseUbuntu?.defaults?.run?.shell).toBe("bash");
    expect(releaseUbuntu?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    expect(releaseUbuntu?.container?.options).toContain("--init");
    expect(
      releaseUbuntu?.steps?.find((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      )?.with?.["cache-bin"],
    ).toBe(false);
    const releaseMacX64 =
      parsedRelease.jobs.build?.strategy?.matrix?.include?.find(
        (entry) => entry.platform === "macos-x64",
      );
    expect(releaseMacX64?.runner).toBe("macos-15");
    expect(releaseMacX64?.target).toBe("x86_64-apple-darwin");
    // Privileged release publish job must not restore Swatinem/rust-cache.
    expect(
      parsedRelease.jobs.publish?.steps?.some((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      ),
    ).toBe(false);
    expect(
      parsedRelease.jobs.publish?.steps?.some((step) =>
        step.run?.includes("PAMU_XTASK_BIN="),
      ),
    ).toBe(true);

    const desktopPackagesRaw = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "desktop-packages.yml"),
      "utf8",
    );
    expect(desktopPackagesRaw).not.toContain("macos-15-intel");
    expect(desktopPackagesRaw).toContain("src-tauri/tauri.prebuilt.conf.json");
    expect(desktopPackagesRaw).not.toContain(
      '{"build":{"beforeBuildCommand":""}}',
    );
    const parsedDesktopPackages = Bun.YAML.parse(desktopPackagesRaw) as {
      jobs: Record<
        string,
        {
          defaults?: { run?: { shell?: string } };
          container?: { image?: string; options?: string };
          strategy?: {
            matrix?: {
              include?: Array<{
                platform?: string;
                runner?: string;
                target?: string;
                ubuntu?: string;
                image?: string;
              }>;
            };
          };
          steps?: Array<{
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(parsedDesktopPackages.jobs["build-frontend-assets"]).toBeDefined();
    expect(
      parsedDesktopPackages.jobs["build-frontend-assets"]?.steps?.some(
        (step) =>
          step.uses === "./.github/actions/build-frontend-assets" &&
          step.with?.["use-cache"] === "true",
      ),
    ).toBe(true);
    const pkgMacX64 =
      parsedDesktopPackages.jobs.package?.strategy?.matrix?.include?.find(
        (entry) => entry.platform === "macos-x64",
      );
    expect(pkgMacX64?.runner).toBe("macos-15");
    expect(pkgMacX64?.target).toBe("x86_64-apple-darwin");
    const pkgUbuntu = parsedDesktopPackages.jobs["package-ubuntu"];
    expect(pkgUbuntu?.defaults?.run?.shell).toBe("bash");
    expect(pkgUbuntu?.container?.image).toMatch(
      /^ghcr\.io\/buktal\/pamu-ci:latest@sha256:[0-9a-f]{64}$/,
    );
    expect(pkgUbuntu?.container?.options).toContain("--init");
    expect(
      pkgUbuntu?.steps?.find((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      )?.with?.["cache-bin"],
    ).toBe(false);
    const smokeUbuntuMatrix =
      parsedDesktopPackages.jobs["smoke-ubuntu"]?.strategy?.matrix?.include ??
      [];
    expect(smokeUbuntuMatrix.map((entry) => entry.ubuntu)).toEqual([
      "24.04",
      "26.04",
    ]);
    for (const entry of smokeUbuntuMatrix) {
      expect(entry.image).toMatch(
        /^ghcr\.io\/buktal\/pamu-smoke:ubuntu-(?:24\.04|26\.04)@sha256:[0-9a-f]{64}$/,
      );
    }

    const ciWorkflow = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8"),
    ) as {
      jobs: Record<
        string,
        {
          outputs?: Record<string, string>;
          defaults?: { run?: { shell?: string } };
          container?: { image?: string; options?: string };
          steps?: Array<{
            id?: string;
            name?: string;
            if?: string;
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    expect(
      ciWorkflow.jobs.changes?.outputs?.rust_platform_tests,
    ).toBeUndefined();
    // Docs-only CI job must remain lightweight without Rust toolchain, rust-cache, or xtask build.
    expect(
      ciWorkflow.jobs.docs?.steps?.some(
        (step) =>
          step.uses?.startsWith("dtolnay/rust-toolchain@") ||
          step.uses?.startsWith("Swatinem/rust-cache@") ||
          step.run?.includes("cargo build"),
      ),
    ).toBe(false);
    expect(
      ciWorkflow.jobs.frontend?.steps?.some((step) =>
        step.run?.includes("PAMU_XTASK_BIN="),
      ),
    ).toBe(true);
    for (const jobId of ["rust-lint", "rust-test"]) {
      const job = ciWorkflow.jobs[jobId];
      expect(job?.defaults?.run?.shell).toBe("bash");
      expect(job?.container?.options).toContain("--init");
      const rustCacheStep = job?.steps?.find((step) =>
        step.uses?.startsWith("Swatinem/rust-cache@"),
      );
      expect(rustCacheStep?.with?.["cache-bin"]).toBe(false);
    }
    const contractsStep = ciWorkflow.jobs["rust-test"]?.steps?.find(
      (step) => step.id === "contracts",
    );
    expect(contractsStep?.if).toContain("steps.nextest.outcome != 'skipped'");
    expect(contractsStep?.if).not.toContain(
      "steps.nextest.outcome == 'success'",
    );
    const platformTestsStep = ciWorkflow.jobs["rust-cross-clippy"]?.steps?.find(
      (step) => step.run?.includes("cargo test --locked --lib"),
    );
    expect(platformTestsStep?.if).toBeUndefined();
    expect(platformTestsStep?.run).toContain("pamu-platform");
    expect(platformTestsStep?.run).toContain("pamu-provider-api");
    expect(platformTestsStep?.run).toContain("pamu-adapter-support");
    expect(platformTestsStep?.run).toContain("pamu-agent-runtime");
    expect(platformTestsStep?.run).toContain("-p pamu");

    const ciDockerfile = readFileSync(
      join(REPO_ROOT, "docker", "ci.Dockerfile"),
      "utf8",
    );
    expect(ciDockerfile).toMatch(/^USER\s+runner$/m);
    expect(ciDockerfile).toContain(
      'SHELL ["/bin/bash", "-euo", "pipefail", "-c"]',
    );
  });

  test("doctor-macos-release.sh enforces architecture, codesign, spctl, and stapler validate", () => {
    const doctorPath = join(
      REPO_ROOT,
      "scripts",
      "release",
      "doctor-macos-release.sh",
    );
    const content = readFileSync(doctorPath, "utf8");
    expect(content).toContain("lipo -archs");
    expect(content).toContain("file -b");
    expect(content).toContain("--expected-arch");
    expect(content).toContain("--tarball");
    expect(content).toContain("codesign --verify --deep --strict");
    expect(content).toContain("spctl -a -vv -t exec");
    expect(content).toContain("xcrun stapler validate");
    expect(content).toContain("PAMU_ENABLE_MAC_SIGN");

    const smokeDockerfile = readFileSync(
      join(REPO_ROOT, "docker", "smoke.Dockerfile"),
      "utf8",
    );
    expect(smokeDockerfile).toContain("ARG UBUNTU_RELEASE=24.04");
    expect(smokeDockerfile).toContain("libwebkit2gtk-4.1-0");
    expect(smokeDockerfile).toContain("xdotool");
    expect(smokeDockerfile).toContain("xvfb");
  });

  test("release doc is indexed in docs/README.md with no broken relative links", () => {
    const readmePath = join(REPO_ROOT, "docs", "README.md");
    const docPath = join(
      REPO_ROOT,
      "docs",
      "release",
      "publishing-and-signing.md",
    );
    expect(existsSync(docPath)).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    expect(readme).toContain("(release/publishing-and-signing.md)");

    const doc = readFileSync(docPath, "utf8");
    const linkPattern = /\[[^\]]+\]\(([^)]+)\)/g;
    for (const match of doc.matchAll(linkPattern)) {
      const target = match[1].split("#")[0];
      if (!target || /^https?:\/\//.test(target)) {
        continue;
      }
      const resolved = resolve(dirname(docPath), target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("smoke fixture generation uses xtask instead of regex-scraping schema.rs", () => {
    expect(
      existsSync(join(REPO_ROOT, "scripts", "release", "seed-smoke-db.mjs")),
    ).toBe(false);

    const desktopPackagesWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "desktop-packages.yml"),
      "utf8",
    );
    expect(desktopPackagesWorkflow).toContain("seed-smoke-db");
    expect(desktopPackagesWorkflow).not.toContain("seed-smoke-db.mjs");

    const macSmoke = readFileSync(
      join(REPO_ROOT, "scripts", "release", "smoke-macos-package.sh"),
      "utf8",
    );
    expect(macSmoke).toContain("--package xtask -- seed-smoke-db");
    expect(macSmoke).not.toContain("seed-smoke-db.mjs");

    const winSmoke = readFileSync(
      join(REPO_ROOT, "scripts", "release", "smoke-windows-package.ps1"),
      "utf8",
    );
    expect(winSmoke).toContain("--package xtask -- seed-smoke-db");
    expect(winSmoke).not.toContain("seed-smoke-db.mjs");

    const manifestBuilder = readFileSync(
      join(REPO_ROOT, "scripts", "release", "build-update-manifest.mjs"),
      "utf8",
    );
    expect(manifestBuilder).toContain("verify-sig");
    expect(manifestBuilder).not.toContain("sigBytes.length === 74");
  });
});
