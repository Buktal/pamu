/**
 * Shared release-script helpers reused across packaging collection and update manifest generation.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

// Computes the lowercase SHA-256 hex digest for a file stream.
export async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
