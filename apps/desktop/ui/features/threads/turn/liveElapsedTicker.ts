/**
 * Live 1-second elapsed-time formatting and visibility-aware ticker shared by active turn rows.
 */

// Formats elapsed seconds into compact tabular duration text (`12s`, `1m 05s`).
export function formatLiveElapsed(startedAt: number | string): string {
  const startMs =
    typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "0s";
  const totalSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

// Runs a 1-second elapsed-time ticker that pauses while the document is hidden and resyncs immediately on return.
export function startLiveElapsedTicker(
  startedAt: number | string,
  onLabel: (label: string) => void,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const sync = () => onLabel(formatLiveElapsed(startedAt));

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startTimer = () => {
    if (timer !== null) return;
    timer = setInterval(sync, 1_000);
  };

  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && document.hidden) {
      stopTimer();
      return;
    }
    sync();
    startTimer();
  };

  sync();
  if (typeof document === "undefined" || !document.hidden) {
    startTimer();
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  return () => {
    stopTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}
