/**
 * Workspace-bounded file path link parser, wrapped-line buffer reconstructor, LRU-cached
 * Rust physical boundary verifier, and xterm.js `ILinkProvider` supporting relative/absolute
 * paths with `:line:col`, `(line,col)`, `#L<n>`, and Python traceback formats.
 */
import type { WorkspaceReferenceValidation } from "@pamu/contracts";
import type {
  IBuffer,
  IBufferLine,
  IBufferRange,
  ILink,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";
import { LRUCache } from "lru-cache";
import { openInExternalEditor } from "@/agent/shell";
import { validateWorkspaceReferences } from "@/agent/workspaceClient";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { useLayoutStore, useWorkbenchSyncStore } from "@/state";

/** Upper bound on cached `(rootKey, relativePath)` file-existence validation entries. */
export const MAX_TERMINAL_LINK_CACHE_ENTRIES = 256;

/** TTL (ms) for cached workspace path validations so created or deleted files refresh promptly. */
export const TERMINAL_LINK_CACHE_TTL_MS = 15_000;

export interface ParsedTerminalPathLink {
  rawText: string;
  startIndex: number;
  endIndex: number;
  relativePath: string;
  line?: number;
  column?: number;
}

export interface WrappedLineSegment {
  bufferLineNumber: number;
  line: Pick<IBufferLine, "length" | "getCell">;
  charStart: number;
  charEnd: number;
}

export interface LogicalWrappedLine {
  text: string;
  segments: WrappedLineSegment[];
}

export type ValidateTerminalPathsFn = (params: {
  workspaceId: string;
  worktreePath: string | null;
  relativePaths: readonly string[];
}) => Promise<readonly WorkspaceReferenceValidation[]>;

export interface TerminalPathClickDeps {
  openExternal?: (params: {
    workspaceId: string;
    worktreePath: string | null;
    relativePath: string;
    line?: number;
  }) => Promise<void>;
  onExternalError?: (error: unknown) => void;
}

const URL_SCHEME_PATTERN = /^(?:https?|mailto|file|wss?|ftp):/i;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:\//;
const PYTHON_FILE_LINE_PATTERN = /File\s+["']([^"'\r\n]+)["'],\s*line\s+(\d+)/g;
// Windows absolute paths stop before `(` or `:line` so `(line, col)` and `:line:col:` suffixes parse cleanly.
const PATH_TOKEN_PATTERN =
  /(?:[a-zA-Z]:[\\/][^\s"'`<>|*?()[\]:\u3000-\u303f\uff00-\uffef]+|(?:\.\.?[\\/]|\/)?(?:[^\s"'`<>|*?()[\]:\u3000-\u303f\uff00-\uffef]+[\\/])+[^\s"'`<>|*?()[\]:\u3000-\u303f\uff00-\uffef]+|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})(?:\(\d+(?:,\s*\d+)?\)|(?::\d+(?::\d+)?|#L\d+(?:C\d+)?))?:?/g;
const LOCATION_SUFFIX_PATTERN =
  /^(.*?)(?:\((\d+)(?:,\s*(\d+))?\)|:(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?)$/;

// Strips leading Windows verbatim prefixes and normalizes path separators to POSIX forward slashes.
function toComparablePosixPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^\\\\\?\\/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/g, "");
}

// Normalizes a candidate absolute or relative file path into a workspace-relative POSIX path, or null if outside root.
export function normalizeTerminalPathToExecutionRoot(
  rawPath: string,
  executionPath: string | null,
): string | null {
  const cleaned = rawPath.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!cleaned || URL_SCHEME_PATTERN.test(cleaned)) {
    return null;
  }

  const posix = toComparablePosixPath(cleaned);
  const isWindowsAbs = WINDOWS_DRIVE_PATTERN.test(posix);
  const isPosixAbs = posix.startsWith("/");

  let relativeCandidate: string;
  if (isWindowsAbs || isPosixAbs) {
    if (!executionPath) return null;
    const normalizedRoot = toComparablePosixPath(executionPath);
    if (!normalizedRoot) return null;
    const comparePath = isWindowsAbs ? posix.toLowerCase() : posix;
    const compareRoot = isWindowsAbs
      ? normalizedRoot.toLowerCase()
      : normalizedRoot;
    if (
      comparePath === compareRoot ||
      !comparePath.startsWith(`${compareRoot}/`)
    ) {
      return null;
    }
    relativeCandidate = posix.slice(normalizedRoot.length + 1);
  } else {
    relativeCandidate = posix;
  }

  const segments: string[] = [];
  for (const segment of relativeCandidate.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      // Fail closed on parent traversal so paths never escape the active execution root.
      return null;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  return segments.join("/");
}

// Parses a positive 1-based line or column integer from a captured regex group.
function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

// Strips trailing sentence/compiler punctuation (`:`, `,`, `;`, `.`, quotes, brackets) without breaking `(line, col)`.
function trimTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0) {
    const ch = token[end - 1];
    if (
      ch === ":" ||
      ch === "," ||
      ch === ";" ||
      ch === "." ||
      ch === "'" ||
      ch === '"' ||
      ch === "`" ||
      ch === ">" ||
      ch === "]"
    ) {
      end -= 1;
      continue;
    }
    if (ch === ")" && !/\(\d+(?:,\s*\d+)?\)$/.test(token.slice(0, end))) {
      end -= 1;
      continue;
    }
    break;
  }
  return token.slice(0, end);
}

// Extracts bounded workspace file path candidates (with optional line & column) from one logical terminal line.
export function parseTerminalPathCandidates(
  lineText: string,
  executionPath: string | null,
): ParsedTerminalPathLink[] {
  if (!lineText.trim()) return [];

  const results: ParsedTerminalPathLink[] = [];
  const occupiedSpans: Array<[number, number]> = [];
  const overlapsExisting = (start: number, end: number) =>
    occupiedSpans.some(([s, e]) => start < e && end > s);

  // 1. Parse Python traceback `File "path", line N` spans first so they retain exact line numbers.
  for (const match of lineText.matchAll(PYTHON_FILE_LINE_PATTERN)) {
    const full = match[0];
    const pathPart = match[1];
    const linePart = match[2];
    const startIndex = match.index;
    if (!full || !pathPart || startIndex === undefined) continue;
    const relativePath = normalizeTerminalPathToExecutionRoot(
      pathPart,
      executionPath,
    );
    if (!relativePath) continue;
    const endIndex = startIndex + full.length;
    occupiedSpans.push([startIndex, endIndex]);
    results.push({
      rawText: full,
      startIndex,
      endIndex,
      relativePath,
      line: parsePositiveInt(linePart),
    });
  }

  // 2. Parse compiler/runtime path tokens (`path:line:col`, `path(line, col)`, `path#Ln`, or relative file paths).
  for (const match of lineText.matchAll(PATH_TOKEN_PATTERN)) {
    const rawMatch = match[0];
    const startIndex = match.index;
    if (!rawMatch || startIndex === undefined) continue;
    const trimmed = trimTrailingPunctuation(rawMatch);
    if (!trimmed || URL_SCHEME_PATTERN.test(trimmed)) continue;
    // Skip URL host/path fragments immediately preceded by `://`.
    if (
      startIndex >= 3 &&
      lineText.slice(startIndex - 3, startIndex) === "://"
    ) {
      continue;
    }
    const endIndex = startIndex + trimmed.length;
    if (overlapsExisting(startIndex, endIndex)) continue;

    const locMatch = LOCATION_SUFFIX_PATTERN.exec(trimmed);
    const pathOnly = locMatch?.[1] ?? trimmed;
    const line = parsePositiveInt(
      locMatch?.[2] ?? locMatch?.[4] ?? locMatch?.[6],
    );
    const column = parsePositiveInt(
      locMatch?.[3] ?? locMatch?.[5] ?? locMatch?.[7],
    );

    // Require either a directory separator or an explicit line location so bare prose tokens (e.g. `v1.0`) are skipped.
    const hasPathSeparator = pathOnly.includes("/") || pathOnly.includes("\\");
    if (!hasPathSeparator && line === undefined) continue;

    const relativePath = normalizeTerminalPathToExecutionRoot(
      pathOnly,
      executionPath,
    );
    if (!relativePath) continue;

    occupiedSpans.push([startIndex, endIndex]);
    results.push({
      rawText: trimmed,
      startIndex,
      endIndex,
      relativePath,
      line,
      column,
    });
  }

  return results.sort((left, right) => left.startIndex - right.startIndex);
}

// Reconstructs the complete unwrapped logical terminal line spanning wrapped xterm buffer rows.
export function collectLogicalWrappedLine(
  buffer: Pick<IBuffer, "length" | "getLine">,
  bufferLineNumber: number,
): LogicalWrappedLine | null {
  let startIdx = bufferLineNumber - 1;
  const targetLine = buffer.getLine(startIdx);
  if (!targetLine) return null;

  while (startIdx > 0) {
    const current = buffer.getLine(startIdx);
    if (!current?.isWrapped) break;
    startIdx -= 1;
  }

  let endIdx = bufferLineNumber - 1;
  while (endIdx + 1 < buffer.length) {
    const next = buffer.getLine(endIdx + 1);
    if (!next?.isWrapped) break;
    endIdx += 1;
  }

  const segments: WrappedLineSegment[] = [];
  let text = "";
  for (let rowIdx = startIdx; rowIdx <= endIdx; rowIdx += 1) {
    const row = buffer.getLine(rowIdx);
    if (!row) break;
    const isLast = rowIdx === endIdx;
    const rowText = row.translateToString(isLast);
    const charStart = text.length;
    text += rowText;
    segments.push({
      bufferLineNumber: rowIdx + 1,
      line: row,
      charStart,
      charEnd: text.length,
    });
  }

  return segments.length > 0 ? { text, segments } : null;
}

// Maps a UTF-16 substring span on one xterm buffer line into 1-based visual cell columns (accurate for CJK wide chars).
export function mapStringSpanToBufferCols(
  line: Pick<IBufferLine, "length" | "getCell">,
  startIndex: number,
  endIndex: number,
): { startCol: number; endCol: number } {
  let charOffset = 0;
  let startCol = -1;
  let endCol = -1;

  for (let col = 0; col < line.length; col += 1) {
    const cell = line.getCell(col);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue; // Trailing spacer cell of a double-width character.
    const chars = cell.getChars();
    const step = chars.length > 0 ? chars.length : 1;
    const cellStart = charOffset;
    const cellEnd = charOffset + step;

    if (startCol === -1 && cellEnd > startIndex) {
      startCol = col + 1;
    }
    if (cellStart < endIndex) {
      endCol = col + width;
    }
    charOffset = cellEnd;
    if (charOffset >= endIndex) break;
  }

  const fallbackStart = Math.max(1, startIndex + 1);
  const fallbackEnd = Math.max(fallbackStart, endIndex);
  return {
    startCol: startCol > 0 ? startCol : fallbackStart,
    endCol: endCol >= Math.max(startCol, 1) ? endCol : fallbackEnd,
  };
}

// Maps a logical-line UTF-16 span across one or more wrapped buffer rows into an xterm `IBufferRange`.
export function mapWrappedSpanToBufferRange(
  logical: LogicalWrappedLine,
  startIndex: number,
  endIndex: number,
): IBufferRange | null {
  const startSeg = logical.segments.find(
    (seg) => startIndex >= seg.charStart && startIndex < seg.charEnd,
  );
  const endSeg = logical.segments.find(
    (seg) => endIndex > seg.charStart && endIndex <= seg.charEnd,
  );
  if (!startSeg || !endSeg) return null;

  const startLocal = startIndex - startSeg.charStart;
  const startEndLocal =
    startSeg === endSeg
      ? endIndex - startSeg.charStart
      : startSeg.charEnd - startSeg.charStart;
  const startCols = mapStringSpanToBufferCols(
    startSeg.line,
    startLocal,
    startEndLocal,
  );

  if (startSeg === endSeg) {
    return {
      start: { x: startCols.startCol, y: startSeg.bufferLineNumber },
      end: { x: startCols.endCol, y: endSeg.bufferLineNumber },
    };
  }

  const endCols = mapStringSpanToBufferCols(
    endSeg.line,
    0,
    endIndex - endSeg.charStart,
  );
  return {
    start: { x: startCols.startCol, y: startSeg.bufferLineNumber },
    end: { x: endCols.endCol, y: endSeg.bufferLineNumber },
  };
}

// Default Rust host path validator delegating to `agent_validate_workspace_references` for symlink-safe physical checks.
const defaultValidatePaths: ValidateTerminalPathsFn = async ({
  workspaceId,
  worktreePath,
  relativePaths,
}) =>
  validateWorkspaceReferences({
    workspaceId,
    worktreePath,
    references: relativePaths.map((relativePath) => ({
      relativePath,
      label: relativePath.split("/").pop() ?? relativePath,
      kind: "file" as const,
    })),
  });

// Creates an LRU-bounded physical file-existence & boundary verifier scoped per execution root.
export function createTerminalPathValidator(
  validatePaths: ValidateTerminalPathsFn = defaultValidatePaths,
  options?: { maxEntries?: number; ttlMs?: number },
) {
  const cache = new LRUCache<string, boolean>({
    max: options?.maxEntries ?? MAX_TERMINAL_LINK_CACHE_ENTRIES,
    ttl: options?.ttlMs ?? TERMINAL_LINK_CACHE_TTL_MS,
  });

  // Batch-verifies candidate relative paths against the physical execution root, accepting files only.
  const verifyBatch = async (
    executionRoot: Pick<
      ExecutionRootContext,
      "workspaceId" | "worktreePath" | "rootKey"
    >,
    relativePaths: readonly string[],
  ): Promise<ReadonlySet<string>> => {
    const valid = new Set<string>();
    const uncached: string[] = [];
    const seen = new Set<string>();

    for (const rel of relativePaths) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const cacheKey = `${executionRoot.rootKey}::${rel}`;
      const cached = cache.get(cacheKey);
      if (cached === true) {
        valid.add(rel);
      } else if (cached === undefined) {
        uncached.push(rel);
      }
    }

    if (uncached.length === 0) {
      return valid;
    }

    try {
      const validations = await validatePaths({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        relativePaths: uncached,
      });
      const resultMap = new Map<string, boolean>();
      for (const item of validations) {
        // Strictly accept readable files only; directories cannot open in read-only code preview.
        resultMap.set(item.relativePath, item.valid && item.kind === "file");
      }
      for (const rel of uncached) {
        const ok = resultMap.get(rel) === true;
        cache.set(`${executionRoot.rootKey}::${rel}`, ok);
        if (ok) {
          valid.add(rel);
        }
      }
    } catch {
      // Fail closed without poisoning the cache if validation IPC is momentarily unavailable.
    }

    return valid;
  };

  return {
    verifyBatch,
    clear: () => cache.clear(),
    size: () => cache.size,
  };
}

// Dispatches a clicked validated workspace file link to read-only code preview (default) or external editor (Alt+Click).
export function activateTerminalWorkspacePathLink(
  params: {
    executionRoot: ExecutionRootContext;
    link: Pick<ParsedTerminalPathLink, "relativePath" | "line">;
    preferExternalEditor: boolean;
  },
  deps: TerminalPathClickDeps = {},
): void {
  const { executionRoot, link, preferExternalEditor } = params;
  if (preferExternalEditor) {
    const openExternal = deps.openExternal ?? openInExternalEditor;
    void openExternal({
      workspaceId: executionRoot.workspaceId,
      worktreePath: executionRoot.worktreePath,
      relativePath: link.relativePath,
      line: link.line,
    }).catch((error) => {
      deps.onExternalError?.(error);
    });
    return;
  }

  useLayoutStore.getState().openSidePaneTab("files");
  useWorkbenchSyncStore.getState().requestOpenWorkspaceFile({
    workspaceId: executionRoot.workspaceId,
    worktreePath: executionRoot.worktreePath,
    rootKey: executionRoot.rootKey,
    relativePath: link.relativePath,
    line: link.line,
  });
}

// Builds an xterm.js `ILinkProvider` resolving wrapped physical execution-root file links on hovered terminal lines.
export function createTerminalWorkspaceLinkProvider(params: {
  term: Pick<Terminal, "buffer">;
  getExecutionRoot: () => ExecutionRootContext | null;
  validator: ReturnType<typeof createTerminalPathValidator>;
  onHoverLinkChange?: (hovering: boolean) => void;
  clickDeps?: TerminalPathClickDeps;
}): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const executionRoot = params.getExecutionRoot();
      if (!executionRoot) {
        callback(undefined);
        return;
      }
      const logical = collectLogicalWrappedLine(
        params.term.buffer.active,
        bufferLineNumber,
      );
      if (!logical) {
        callback(undefined);
        return;
      }
      const candidates = parseTerminalPathCandidates(
        logical.text,
        executionRoot.executionPath,
      );
      if (candidates.length === 0) {
        callback(undefined);
        return;
      }

      void params.validator
        .verifyBatch(
          executionRoot,
          candidates.map((c) => c.relativePath),
        )
        .then((validPaths) => {
          const links: ILink[] = [];
          for (const candidate of candidates) {
            if (!validPaths.has(candidate.relativePath)) continue;
            const range = mapWrappedSpanToBufferRange(
              logical,
              candidate.startIndex,
              candidate.endIndex,
            );
            if (!range) continue;
            if (
              bufferLineNumber < range.start.y ||
              bufferLineNumber > range.end.y
            ) {
              continue;
            }
            links.push({
              text: candidate.rawText,
              range,
              hover: () => params.onHoverLinkChange?.(true),
              leave: () => params.onHoverLinkChange?.(false),
              activate: (event) => {
                params.onHoverLinkChange?.(false);
                const currentRoot = params.getExecutionRoot();
                if (!currentRoot) return;
                activateTerminalWorkspacePathLink(
                  {
                    executionRoot: currentRoot,
                    link: candidate,
                    preferExternalEditor: event.altKey,
                  },
                  params.clickDeps,
                );
              },
            });
          }
          callback(links.length > 0 ? links : undefined);
        })
        .catch(() => {
          callback(undefined);
        });
    },
  };
}
