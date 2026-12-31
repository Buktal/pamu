/**
 * Cross-file full-text search (Grep) panel inside the Workspace Files pane.
 * Queries `grepWorkspaceFiles` (ripgrep `ignore` + `grep-searcher`), groups matches by file,
 * opens matched files in the read-only preview pane, and launches external editors at exact lines.
 */

import type {
  WorkspaceGrepMatch,
  WorkspaceGrepResponse,
} from "@pamu/contracts";
import { cn } from "cn";
import { debounce } from "es-toolkit";
import { CaseSensitive, ExternalLink, Regex, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { grepWorkspaceFiles } from "@/agent/workspaceClient";
import { Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage } from "@/i18n";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  type ImeCompositionGuard,
} from "@/lib/ime";

// Highlights up to 8 literal or regex occurrences of `query` inside a matched grep line.
function highlightGrepLine(
  text: string,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  let pattern: RegExp | null = null;
  try {
    const flags = caseSensitive ? "g" : "gi";
    const source = useRegex
      ? trimmed
      : trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern = new RegExp(source, flags);
  } catch {
    return text;
  }
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let count = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined || match[0].length === 0) break;
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <mark
        key={`${match.index}-${count}`}
        className="rounded-xs bg-find-highlight text-foreground"
      >
        {match[0]}
      </mark>,
    );
    lastIndex = match.index + match[0].length;
    count += 1;
    if (count >= 8) break;
  }
  if (count === 0) return text;
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export interface GrepFileGroup {
  relativePath: string;
  fileName: string;
  matches: WorkspaceGrepMatch[];
}

// Groups flat line-level grep matches into deterministic file-ordered buckets.
export function groupGrepMatchesByFile(
  matches: readonly WorkspaceGrepMatch[],
): GrepFileGroup[] {
  const byFile = new Map<string, GrepFileGroup>();
  for (const match of matches) {
    let group = byFile.get(match.relativePath);
    if (!group) {
      const fileName =
        match.relativePath.split("/").pop() ?? match.relativePath;
      group = { relativePath: match.relativePath, fileName, matches: [] };
      byFile.set(match.relativePath, group);
    }
    group.matches.push(match);
  }
  return Array.from(byFile.values());
}

export interface WorkspaceGrepPanelProps {
  executionRoot: ExecutionRootContext;
  onSelectFile: (relativePath: string, lineNumber?: number) => void;
  onOpenLineExternal: (relativePath: string, line: number) => void;
}

// Renders one file group of grep matches with clickable line jump and external editor actions.
export function GrepMatchGroupCard({
  group,
  query = "",
  caseSensitive = false,
  regex = false,
  onSelectFile,
  onOpenLineExternal,
}: {
  group: GrepFileGroup;
  query?: string;
  caseSensitive?: boolean;
  regex?: boolean;
  onSelectFile: (relativePath: string, lineNumber?: number) => void;
  onOpenLineExternal: (relativePath: string, line: number) => void;
}) {
  const { t } = useTranslation();
  const lastSlash = group.relativePath.lastIndexOf("/");
  const parentDir =
    lastSlash >= 0 ? group.relativePath.slice(0, lastSlash) : null;
  return (
    <div className="flex flex-col gap-0.5 py-1.5">
      <Pressable
        type="button"
        onClick={() => onSelectFile(group.relativePath)}
        title={group.relativePath}
        className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs hover:bg-surface-hover"
      >
        <WorkspaceFileIcon
          kind="file"
          name={group.fileName}
          className="size-3.5 shrink-0"
        />
        <span className="max-w-[65%] shrink-0 truncate font-medium text-foreground">
          {group.fileName}
        </span>
        {parentDir && (
          <span className="min-w-0 truncate font-mono text-subtle-foreground">
            {parentDir}
          </span>
        )}
        <span className="ml-auto shrink-0 font-mono tabular-nums text-subtle-foreground">
          {group.matches.length}
        </span>
      </Pressable>
      {group.matches.map((match) => (
        <div
          key={`${group.relativePath}:${match.lineNumber}`}
          className="group/match flex items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:bg-surface-hover"
        >
          <Pressable
            type="button"
            data-testid={`grep-match-line-${match.lineNumber}`}
            onClick={() => onSelectFile(group.relativePath, match.lineNumber)}
            className="flex min-w-0 flex-1 items-baseline gap-2 text-left font-mono text-xs"
          >
            <span className="w-8 shrink-0 text-right tabular-nums text-subtle-foreground">
              {match.lineNumber}
            </span>
            <span className="min-w-0 truncate text-muted-foreground">
              {highlightGrepLine(
                match.lineText.trim(),
                query,
                caseSensitive,
                regex,
              )}
            </span>
          </Pressable>
          <Tooltip>
            <TooltipTrigger
              render={
                <Pressable
                  type="button"
                  aria-label={t("files.grepOpenLineExternal")}
                  onClick={() =>
                    onOpenLineExternal(group.relativePath, match.lineNumber)
                  }
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/match:opacity-100 focus-visible:opacity-100"
                />
              }
            >
              <ExternalLink className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="left">
              <span className="text-sm">{t("files.grepOpenLineExternal")}</span>
            </AppTooltipContent>
          </Tooltip>
        </div>
      ))}
    </div>
  );
}

// Debounced cross-file ripgrep search panel with case/regex toggles and file-grouped results.
export function WorkspaceGrepPanel({
  executionRoot,
  onSelectFile,
  onOpenLineExternal,
}: WorkspaceGrepPanelProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [composing, setComposing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<WorkspaceGrepResponse | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());

  useEffect(() => {
    if (composing) {
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setResponse(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    const runSearch = debounce(() => {
      void grepWorkspaceFiles({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        request: {
          query: trimmed,
          caseSensitive,
          regex,
          maxResults: 200,
        },
      })
        .then((res) => {
          if (cancelled) return;
          setResponse(res);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setResponse(null);
          setError(extractErrorMessage(err));
          setLoading(false);
        });
    }, 220);
    runSearch();
    return () => {
      cancelled = true;
      runSearch.cancel();
    };
  }, [
    caseSensitive,
    composing,
    executionRoot.workspaceId,
    executionRoot.worktreePath,
    query,
    regex,
  ]);

  const groups = useMemo(
    () => groupGrepMatchesByFile(response?.matches ?? []),
    [response?.matches],
  );

  return (
    <div
      data-testid="workspace-grep-panel"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border-subtle px-2.5 py-2">
        <AppInputGroup className="h-7 min-w-0 flex-1 rounded-md">
          <InputGroupAddon align="inline-start">
            <Search
              aria-hidden="true"
              className="size-3.5 text-subtle-foreground"
            />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={inputRef}
            data-testid="workspace-grep-input"
            value={query}
            onCompositionStart={() => {
              imeGuardRef.current.onCompositionStart();
              setComposing(true);
            }}
            onCompositionEnd={(event) => {
              imeGuardRef.current.onCompositionEnd();
              setQuery(event.currentTarget.value);
              setComposing(false);
            }}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) =>
              handleImeSafeSearchEscape(
                event,
                query,
                () => setQuery(""),
                imeGuardRef.current,
              )
            }
            placeholder={t("files.grepPlaceholder")}
            aria-label={t("files.grepToggleLabel")}
            className="text-sm"
          />
          <InputGroupAddon align="inline-end" className="gap-0.5 pr-0.5">
            {query && (
              <InputGroupButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.clearSearch")}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                className="size-5.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3.5" />
              </InputGroupButton>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <InputGroupButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("files.grepCaseSensitive")}
                    aria-pressed={caseSensitive}
                    onClick={() => setCaseSensitive((v) => !v)}
                    className={cn(
                      "size-5.5 text-muted-foreground",
                      caseSensitive && "bg-selected text-foreground",
                    )}
                  />
                }
              >
                <CaseSensitive className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{t("files.grepCaseSensitive")}</span>
              </AppTooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <InputGroupButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("files.grepRegex")}
                    aria-pressed={regex}
                    onClick={() => setRegex((v) => !v)}
                    className={cn(
                      "size-5.5 text-muted-foreground",
                      regex && "bg-selected text-foreground",
                    )}
                  />
                }
              >
                <Regex className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">{t("files.grepRegex")}</span>
              </AppTooltipContent>
            </Tooltip>
          </InputGroupAddon>
        </AppInputGroup>
      </div>

      {response && !loading && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
          <span>
            {t("files.grepMatchesCount", { count: response.matches.length })} ·{" "}
            {t("files.grepFilesCount", { count: groups.length })}
          </span>
          {response.truncated && (
            <StatusBadge tone="warning">
              {t("files.grepTruncatedBadge")}
            </StatusBadge>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <AppSpinner className="size-3.5" />
            <span>{t("files.grepSearching")}</span>
          </div>
        ) : error ? (
          <p className="px-2 py-4 text-xs text-destructive-surface-foreground">
            {error}
          </p>
        ) : !query.trim() ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">
            {t("files.grepEmptyPrompt")}
          </p>
        ) : groups.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">
            {t("files.grepNoMatches")}
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border-subtle">
            {groups.map((group) => (
              <GrepMatchGroupCard
                key={group.relativePath}
                group={group}
                query={query}
                caseSensitive={caseSensitive}
                regex={regex}
                onSelectFile={onSelectFile}
                onOpenLineExternal={onOpenLineExternal}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
