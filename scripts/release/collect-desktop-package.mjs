/**
 * Collects one or more native installers for a Rust target and records source metadata
 * plus SHA-256 checksums for the desktop packaging workflow.
 */
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeFileSha256 } from "./release-utils.mjs";

const BUNDLE_EXTENSIONS = new Map([
  ["appimage", ".AppImage"],
  ["deb", ".deb"],
  ["dmg", ".dmg"],
  ["nsis", ".exe"],
]);

// Parses and validates a comma-separated bundle format list (e.g. "deb,appimage").
export function parseBundleFormats(rawFormats) {
  if (typeof rawFormats !== "string" || rawFormats.trim().length === 0) {
    throw new Error("Expected at least one bundle format");
  }

  const parsed = [];
  const seen = new Set();
  for (const token of rawFormats.split(",")) {
    const format = token.trim();
    if (!format) {
      throw new Error(`Empty bundle format entry in "${rawFormats}"`);
    }
    if (!BUNDLE_EXTENSIONS.has(format)) {
      throw new Error(
        `Unsupported bundle format "${format}". Supported formats: ${[...BUNDLE_EXTENSIONS.keys()].join(", ")}`,
      );
    }
    if (seen.has(format)) {
      throw new Error(`Duplicate bundle format "${format}"`);
    }
    seen.add(format);
    parsed.push(format);
  }

  return parsed;
}

// Collects all requested bundle formats, writes SHA256SUMS and build.json, and returns metadata.
export async function collectDesktopPackage({
  target,
  formats,
  revision,
  cargoTargetDir = process.env.CARGO_TARGET_DIR ?? "target",
  tauriConfigPath = "apps/desktop/src-tauri/tauri.conf.json",
  destination = "desktop-package",
}) {
  if (!target || !Array.isArray(formats) || formats.length === 0 || !revision) {
    throw new Error("Expected a Rust target, bundle format(s), and GITHUB_SHA");
  }

  const config = JSON.parse(await readFile(tauriConfigPath, "utf8"));
  const collected = [];

  for (const format of formats) {
    const extension = BUNDLE_EXTENSIONS.get(format);
    if (!extension) {
      throw new Error(`Unsupported bundle format "${format}"`);
    }

    const bundlesDir = join(
      cargoTargetDir,
      target,
      "release",
      "bundle",
      format,
    );
    const entries = await readdir(bundlesDir, { withFileTypes: true });
    const installers = entries.filter(
      (entry) => entry.isFile() && entry.name.endsWith(extension),
    );
    if (installers.length !== 1) {
      throw new Error(
        `Expected one ${extension} installer in ${bundlesDir}, found ${installers.length}`,
      );
    }

    const artifact = installers[0].name;
    const source = join(bundlesDir, artifact);
    const sha256 = await computeFileSha256(source);
    const bytes = (await stat(source)).size;
    collected.push({ format, artifact, bytes, sha256, source });
  }

  await mkdir(destination, { recursive: true });
  for (const item of collected) {
    await copyFile(item.source, join(destination, item.artifact));
  }

  const checksumLines = collected
    .map((item) => `${item.sha256}  ${item.artifact}`)
    .join("\n");
  await writeFile(join(destination, "SHA256SUMS"), `${checksumLines}\n`);

  const primary = collected[0];
  const metadata = {
    product: config.productName,
    identifier: config.identifier,
    version: config.version,
    revision,
    target,
    artifact: primary.artifact,
    bytes: primary.bytes,
    sha256: primary.sha256,
    artifacts: collected.map(({ format, artifact, bytes, sha256 }) => ({
      format,
      artifact,
      bytes,
      sha256,
    })),
  };

  await writeFile(
    join(destination, "build.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );

  return metadata;
}

// Executes the CLI entrypoint when invoked directly via Node or Bun.
async function runCli() {
  const [, , target, rawFormats] = process.argv;
  const revision = process.env.GITHUB_SHA;
  if (!target || !rawFormats || !revision) {
    throw new Error("Expected a Rust target, bundle format(s), and GITHUB_SHA");
  }
  const formats = parseBundleFormats(rawFormats);
  await collectDesktopPackage({ target, formats, revision });
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await runCli();
}
