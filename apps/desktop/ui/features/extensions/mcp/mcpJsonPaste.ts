/**
 * Compatibility facade re-exporting External MCP smart paste and secret-safe JSON sync helpers.
 */
export {
  EMPTY_MCP_SECRET_SNAPSHOT,
  hasMeaningfulMcpDraftContent,
  MAX_MCP_JSON_PASTE_BYTES,
  MAX_MCP_JSON_PASTE_SERVERS,
  MCP_MASKED_SECRET_SENTINEL,
  type McpJsonPasteParseResult,
  type McpSecretSnapshot,
  parseMaskedMcpSnippetToDraft,
  parseMcpJsonSnippet,
  pruneCreatedMcpJsonEntries,
  resolveMaskedCreateBatch,
  serializeMcpDraftToMaskedJson,
} from "./paste";
