/** Pure provider display labels shared by workspace and host-task presentation. */
const PROVIDER_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};

// Returns a short display label while preserving unknown provider identifiers.
export function providerDisplayLabel(providerId: string): string {
  return PROVIDER_DISPLAY_LABELS[providerId] ?? providerId;
}
