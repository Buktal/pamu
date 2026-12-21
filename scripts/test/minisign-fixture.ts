/**
 * Real Ed25519 minisign keypair and prehashed signature generator for release manifest tests,
 * using Node/Bun built-in `node:crypto` so test fixtures pass true `minisign-verify` checks.
 */
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";

export interface TestMinisignKeypair {
  keyId: Buffer;
  privateKey: KeyObject;
  tauriPubkey: string;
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

// Produces a real prehashed Ed25519 minisign signature box wrapped in Tauri's base64 format.
export function signMinisignPayload(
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
  const sigBox = [
    "untrusted comment: signature from tauri secret key",
    sigBin.toString("base64"),
    `trusted comment: ${trustedComment}`,
    globalSignature.toString("base64"),
  ].join("\n");
  return Buffer.from(`${sigBox}\n`, "utf8").toString("base64");
}
