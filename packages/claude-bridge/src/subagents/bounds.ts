// Explicit memory upper bounds for Claude Code subagent tracking caches.
// Mirrors Rust adapter registry ceilings in `core/adapters/support/src/subagents.rs`
// (`DEFAULT_MAX_SUBAGENT_HISTORY = 128`, per-child LRU `256`).

/** Maximum tracked subagent records retained within a single parent turn. */
export const MAX_TRACKED_SUBAGENTS = 128;

/** Maximum `tool_use_id` / `task_id` alias entries mapped to canonical subagent IDs. */
export const MAX_SUBAGENT_ALIASES = 256;

/** Maximum top-level `Agent`/`Task` tool metadata hints cached per parent turn. */
export const MAX_SUBAGENT_TOOL_HINTS = 128;

/** Maximum active bubbled interaction origins retained per parent turn. */
export const MAX_SUBAGENT_INTERACTION_ORIGINS = 128;

/** Maximum per-subagent block, tool metadata, or active stream-block entries retained. */
export const MAX_SUBAGENT_PER_AGENT_BLOCKS = 256;

/** Maximum concurrent background subagent history hydration promises tracked per parent turn. */
export const MAX_SUBAGENT_PENDING_HYDRATIONS = 128;

/** Maximum idempotent hydrated trace keys retained per subagent record. */
export const MAX_SUBAGENT_HYDRATED_KEYS = 512;

/** Maximum trailing SDK subagent messages hydrated per settlement or heartbeat pass. */
export const MAX_HYDRATED_SUBAGENT_MESSAGES = 100;
