/**
 * Shared release-script helpers reused across packaging collection, signing preflight,
 * and update manifest generation.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { parse as parseSemVer } from "semver";

export const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

// Validates a SemVer 2.0.0 version string without a leading "v" prefix or surrounding whitespace.
export function isValidSemVer(version) {
  if (
    typeof version !== "string" ||
    version !== version.trim() ||
    /^[v=]/i.test(version)
  ) {
    return false;
  }
  return parseSemVer(version) !== null;
}

// Computes the lowercase SHA-256 hex digest for a file stream.
export async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
