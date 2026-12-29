/**
 * New-tab launcher shown when the right side pane opens with no active tabs or when `+` is clicked.
 * Combines quick URL navigation and workspace file search with a compact 2-column tool grid.
 */
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { Bot, FolderTree, GitCompareArrows, Globe, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { searchWorkspaceFiles } from "@/agent/workspaceClient";
import { Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { normalizeBrowserAddressInput } from "@/lib/browser-preview";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { isImeComposing } from "@/lib/shortcuts";
import { useLayoutStore } from "@/state";

export interface SidePaneNewTabLauncherProps {
  executionRoot: ExecutionRootContext | null;
  activeThreadId: string | null;
  onOpenFile?: (relativePath: string) => void;
}

const EXPLICIT_URL_INTENT_RE =
  /^(?:https?:\/\/|localhost(?::|\/|$)|127\.0\.0\.1(?::|\/|$)|\[::1\])/i;
const LOOPBACK_OR_IPV4_RE =
  /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?(?:\/.*)?$/i;
const WEB_URL_TLD_RE =
  /^(?:com|org|net|io|dev|app|ai|co|edu|gov|cn|uk|de|jp|fr|kr|me|gg|tv|xyz|info|biz|site|online|cloud|tech|store|shop|news|blog|wiki|page|link|so|to|cc|fm|im|in|au|ca|eu|us|ch|nl|se|no|es|it|br|ru|hk|tw|sg|local|test)$/i;

// Checks whether the user typed a web URL, loopback/IPv4 address, host:port, or known-TLD domain.
export function tryParseQuickUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed) && !LOOPBACK_OR_IPV4_RE.test(trimmed)) {
    const slashIndex = trimmed.indexOf("/");
    const authority = slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed;
    if (!authority || authority.startsWith(".") || authority.endsWith(".")) {
      return null;
    }
    const portMatch = authority.match(
      /^([a-z0-9-]+(?:\.[a-z0-9-]+)*):(\d{1,5})$/i,
    );
    if (!portMatch) {
      if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(authority)) return null;
      const lastLabel = authority.slice(authority.lastIndexOf(".") + 1);
      if (!WEB_URL_TLD_RE.test(lastLabel)) return null;
    }
  }
  const normalized = normalizeBrowserAddressInput(trimmed);
  if (!normalized.ok || normalized.url === "about:blank") return null;
  return normalized.url;
}

// Renders the quick-open search input and 2-column tool launcher inside the right side pane.
export function SidePaneNewTabLauncher({
  executionRoot,
  activeThreadId,
  onOpenFile,
}: SidePaneNewTabLauncherProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [fileResults, setFileResults] = useState<WorkspaceFileEntry[]>([]);
  const [resolvedQuery, setResolvedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const submitSeqRef = useRef(0);

  const trimmedQuery = query.trim();
  const quickUrl = tryParseQuickUrl(query);
  const freshFileResults = resolvedQuery === trimmedQuery ? fileResults : [];

  useEffect(() => {
    if (!executionRoot || !trimmedQuery) {
      setFileResults([]);
      setResolvedQuery("");
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchWorkspaceFiles({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        query: trimmedQuery,
        limit: 8,
      })
        .then((res) => {
          if (!cancelled) {
            setFileResults(res.entries.filter((e) => e.kind === "file"));
            setResolvedQuery(trimmedQuery);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setFileResults([]);
            setResolvedQuery(trimmedQuery);
            setSearching(false);
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [executionRoot, trimmedQuery]);

  const layout = useLayoutStore.getState();

  const handleSubmit = () => {
    if (!trimmedQuery) return;
    const hasExplicitUrlIntent = EXPLICIT_URL_INTENT_RE.test(trimmedQuery);
    if (hasExplicitUrlIntent && quickUrl) {
      layout.openBrowserTab({ url: quickUrl });
      return;
    }
    if (resolvedQuery === trimmedQuery && !searching) {
      const first = freshFileResults[0];
      if (first && executionRoot && onOpenFile) {
        onOpenFile(first.relativePath);
        return;
      }
      if (quickUrl) {
        layout.openBrowserTab({ url: quickUrl });
      }
      return;
    }
    if (!executionRoot || !onOpenFile) {
      if (quickUrl) layout.openBrowserTab({ url: quickUrl });
      return;
    }
    // Resolve Enter immediately inside the debounce window so matching files never open as URLs.
    submitSeqRef.current += 1;
    const seq = submitSeqRef.current;
    void searchWorkspaceFiles({
      workspaceId: executionRoot.workspaceId,
      worktreePath: executionRoot.worktreePath,
      query: trimmedQuery,
      limit: 8,
    })
      .then((res) => {
        if (submitSeqRef.current !== seq) return;
        const first = res.entries.find((entry) => entry.kind === "file");
        if (first) {
          onOpenFile(first.relativePath);
        } else if (quickUrl) {
          layout.openBrowserTab({ url: quickUrl });
        }
      })
      .catch(() => {
        if (submitSeqRef.current === seq && quickUrl) {
          layout.openBrowserTab({ url: quickUrl });
        }
      });
  };

  return (
    <section
      data-testid="side-pane-new-tab-launcher"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center overflow-y-auto bg-background px-6 py-12"
    >
      <div className="flex w-full max-w-lg flex-col gap-5">
        <AppInputGroup className="h-10 rounded-xl">
          <InputGroupAddon align="inline-start">
            <Search className="size-4 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            value={query}
            spellCheck={false}
            autoComplete="off"
            data-testid="side-pane-new-tab-search"
            placeholder={t("sidePane.newTabSearchPlaceholder")}
            aria-label={t("sidePane.newTabSearchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                handleSubmit();
              } else if (event.key === "Escape" && query.length > 0) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
        </AppInputGroup>

        {(quickUrl || freshFileResults.length > 0 || searching) && (
          <div className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-card p-1.5">
            {quickUrl && (
              <Pressable
                type="button"
                data-testid="side-pane-quick-open-url"
                onClick={() => layout.openBrowserTab({ url: quickUrl })}
                className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-foreground transition-colors hover:bg-hover"
              >
                <Globe className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono">{quickUrl}</span>
              </Pressable>
            )}
            {freshFileResults.map((entry) => (
              <Pressable
                key={entry.relativePath}
                type="button"
                onClick={() => onOpenFile?.(entry.relativePath)}
                className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors hover:bg-hover"
              >
                <WorkspaceFileIcon
                  name={entry.label}
                  kind="file"
                  className="size-4 shrink-0"
                />
                <span className="truncate font-medium text-foreground">
                  {entry.label}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                  {entry.relativePath}
                </span>
              </Pressable>
            ))}
            {!quickUrl && searching && freshFileResults.length === 0 && (
              <p className="px-2.5 py-2 text-sm text-subtle-foreground">
                {t("files.searching")}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-2">
          <span className="px-0.5 text-xs font-medium text-subtle-foreground">
            {t("sidePane.openSectionHeading")}
          </span>
          <div className="grid grid-cols-2 gap-2.5">
            <Pressable
              type="button"
              data-testid="side-pane-launch-files"
              onClick={() => layout.openSidePaneTab("files")}
              className="flex items-center gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-3 text-left transition-colors hover:bg-surface-hover"
            >
              <FolderTree className="size-4 shrink-0 text-muted-foreground" />
              <span className="text-base font-medium text-foreground">
                {t("sidePane.tabFiles")}
              </span>
            </Pressable>
            <Pressable
              type="button"
              data-testid="side-pane-launch-changes"
              onClick={() => layout.openSidePaneTab("changes")}
              className="flex items-center gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-3 text-left transition-colors hover:bg-surface-hover"
            >
              <GitCompareArrows className="size-4 shrink-0 text-muted-foreground" />
              <span className="text-base font-medium text-foreground">
                {t("sidePane.tabChanges")}
              </span>
            </Pressable>
            <Pressable
              type="button"
              data-testid="side-pane-launch-browser"
              onClick={() =>
                layout.openBrowserTab({
                  title: t("browserPreview.defaultTabTitle"),
                })
              }
              className="flex items-center gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-3 text-left transition-colors hover:bg-surface-hover"
            >
              <Globe className="size-4 shrink-0 text-muted-foreground" />
              <span className="text-base font-medium text-foreground">
                {t("browserPreview.newTab")}
              </span>
            </Pressable>
            {activeThreadId && (
              <Pressable
                type="button"
                data-testid="side-pane-launch-subagents"
                onClick={() => layout.openSubagentDirectoryTab(activeThreadId)}
                className="flex items-center gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-3 text-left transition-colors hover:bg-surface-hover"
              >
                <Bot className="size-4 shrink-0 text-muted-foreground" />
                <span className="text-base font-medium text-foreground">
                  {t("subagents.directoryTitle")}
                </span>
              </Pressable>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
