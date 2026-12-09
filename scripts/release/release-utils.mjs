/**
 * Shared release-script helpers reused across packaging collection, signing preflight,
 * and update manifest generation.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

// Validates a SemVer 2.0.0 version string without a leading "v" prefix.
export function isValidSemVer(version) {
  return typeof version === "string" && SEMVER_PATTERN.test(version);
}

// Computes the lowercase SHA-256 hex digest for a file stream.
export async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
