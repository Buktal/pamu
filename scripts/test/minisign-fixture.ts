/**
 * Real Ed25519 minisign keypair, prehashed signature generator, and four-platform
 * updater artifact seeder for release manifest tests using Node/Bun `node:crypto`.
 */
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TestMinisignKeypair {
  keyId: Buffer;
  privateKey: KeyObject;
  tauriPubkey: string;
}

export interface SeededPlatformArtifact {
  file: string;
  sha256: string;
  sig: string;
}

// Generates a real Ed25519 minisign keypair formatted as Tauri's base64-wrapped pubkey string.
export function generateTestMinisignKeypair(
  keyIdHex = "0102030405060708",
): TestMinisignKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPublicKey = spkiDer.subarray(spkiDer.length - 32);
  const keyId = Buffer.from(keyIdHex, "hex");
  const pubBin = Buffer.concat([
    Buffer.from([0x45, 0x64]),
    keyId,
    rawPublicKey,
  ]);
  const pubBox = [
    `untrusted comment: minisign public key: ${keyIdHex.toUpperCase()}`,
    pubBin.toString("base64"),
  ].join("\n");
  return {
    keyId,
    privateKey,
    tauriPubkey: Buffer.from(`${pubBox}\n`, "utf8").toString("base64"),
  };
}

// Produces a real prehashed Ed25519 4-line plaintext minisign signature box.
export function signMinisignPayloadBox(
  keypair: TestMinisignKeypair,
  payload: string | Buffer,
  filename: string,
): string {
  const payloadBytes =
    typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const prehash = createHash("blake2b512").update(payloadBytes).digest();
  const signature = sign(null, prehash, keypair.privateKey);
  const sigBin = Buffer.concat([
    Buffer.from([0x45, 0x44]),
    keypair.keyId,
    signature,
  ]);
  const trustedComment = `timestamp:1700000000\tfile:${filename}\tprehashed`;
  const globalSignature = sign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]),
    keypair.privateKey,
  );
  return [
    "untrusted comment: signature from tauri secret key",
    sigBin.toString("base64"),
    `trusted comment: ${trustedComment}`,
    globalSignature.toString("base64"),
  ].join("\n");
}

// Produces a real prehashed Ed25519 minisign signature box wrapped in Tauri's base64 format.
export function signMinisignPayload(
  keypair: TestMinisignKeypair,
  payload: string | Buffer,
  filename: string,
): string {
  const sigBox = signMinisignPayloadBox(keypair, payload, filename);
  return Buffer.from(`${sigBox}\n`, "utf8").toString("base64");
}

// Populates a 4-platform release artifacts directory signed with a real Ed25519 minisign keypair.
export function seedFourPlatformArtifacts(
  root: string,
  options: {
    version?: string;
    keypair?: TestMinisignKeypair;
  } = {},
): {
  keypair: TestMinisignKeypair;
  artifacts: Record<string, SeededPlatformArtifact>;
} {
  const version = options.version ?? "0.2.0";
  const keypair = options.keypair ?? generateTestMinisignKeypair();
  const entries = {
    "windows-x86_64": {
      file: `Pamu_${version}_x64-setup.exe`,
      payload: "win-installer-bytes",
    },
    "darwin-aarch64": {
      file: `Pamu_${version}_aarch64.app.tar.gz`,
      payload: "mac-arm64-bytes",
    },
    "darwin-x86_64": {
      file: `Pamu_${version}_x64.app.tar.gz`,
      payload: "mac-x64-bytes",
    },
    "linux-x86_64": {
      file: `Pamu_${version}_amd64.AppImage`,
      payload: "linux-appimage-bytes",
    },
  };
  const artifacts: Record<string, SeededPlatformArtifact> = {};

  for (const [platform, info] of Object.entries(entries)) {
    const dir = join(root, platform);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, info.file), info.payload);
    const sha256 = createHash("sha256").update(info.payload).digest("hex");
    const sig = signMinisignPayload(keypair, info.payload, info.file);
    writeFileSync(join(dir, `${info.file}.sig`), `${sig}\n`, "utf8");
    writeFileSync(join(dir, "SHA256SUMS"), `${sha256}  ${info.file}\n`, "utf8");
    artifacts[platform] = { file: info.file, sha256, sig };
  }

  return { keypair, artifacts };
}
