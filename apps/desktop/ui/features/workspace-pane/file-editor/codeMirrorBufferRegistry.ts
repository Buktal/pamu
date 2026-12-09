/**
 * Lightweight runtime cache storing opaque CodeMirror 6 buffer snapshots (EditorState + scroll snapshot)
 * outside React component state so switching tabs, switching threads/worktrees, or collapsing the side pane
 * preserves undo/redo history, cursor selection, and scroll position without statically importing CodeMirror.
 */

export interface CodeMirrorBufferEntry {
  state: unknown;
  scroll: unknown;
  resetNonce: number;
}

const bufferMap = new Map<string, CodeMirrorBufferEntry>();

// Builds the composite cache key identifying one open file buffer inside an execution root.
function makeBufferKey(rootKey: string, relativePath: string): string {
  return `${rootKey}\0${relativePath}`;
}

// Reads a cached CodeMirror buffer snapshot for one execution-root file if present.
export function getCodeMirrorBuffer(
  rootKey: string,
  relativePath: string,
): CodeMirrorBufferEntry | undefined {
  return bufferMap.get(makeBufferKey(rootKey, relativePath));
}

// Stores or updates the cached CodeMirror buffer snapshot for one execution-root file.
export function setCodeMirrorBuffer(
  rootKey: string,
  relativePath: string,
  entry: CodeMirrorBufferEntry,
): void {
  bufferMap.set(makeBufferKey(rootKey, relativePath), entry);
}

// Removes one cached CodeMirror buffer entry (e.g. on tab close, LRU eviction, or discard).
export function clearCodeMirrorBuffer(
  rootKey: string,
  relativePath: string,
): void {
  bufferMap.delete(makeBufferKey(rootKey, relativePath));
}

// Clears every cached CodeMirror buffer belonging to a single execution root.
export function clearExecutionRootCodeMirrorBuffers(rootKey: string): void {
  const prefix = `${rootKey}\0`;
  for (const key of [...bufferMap.keys()]) {
    if (key.startsWith(prefix)) {
      bufferMap.delete(key);
    }
  }
}

// Clears all cached CodeMirror buffers globally (intended for unit test teardown).
export function clearAllCodeMirrorBuffers(): void {
  bufferMap.clear();
}
