/**
 * Right sibling sheet shell hosting the top-level Files and Changes workbench tabs.
 * Renders as a sibling `rounded-xl border border-border-subtle bg-background` sheet beside `<main>`,
 * owns Win/Linux window caption buttons while open, and uses SegmentedControl + EmptyState compositions.
 */

import { cn } from "cn";
import {
  ExternalLink,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompareArrows,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openInExternalEditor } from "@/agent/shell";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { PanelRightExpandedIcon } from "@/components/icons";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { WindowControls } from "@/components/WindowControls";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import {
  appToast,
  resolvePlatformShellChrome,
  type SidePaneTab,
  useLayoutStore,
  useSettingsStore,
} from "@/state";

const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

export interface WorkspaceSidePaneProps {
  executionRoot: ExecutionRootContext | null;
  filesSlot?: ReactNode;
  changesSlot?: ReactNode;
}

// Placeholder empty body rendered for Files / Changes tabs when no workspace or slot view is mounted.
function SidePanePlaceholder({
  tab,
  executionRoot,
}: {
  tab: SidePaneTab;
  executionRoot: ExecutionRootContext | null;
}) {
  const { t } = useTranslation();
  const Icon = tab === "files" ? FolderTree : GitCompareArrows;

  if (!executionRoot) {
    return (
      <EmptyState
        compact
        data-testid="side-pane-empty-workspace"
        icon={<FolderOpen className="size-4" />}
        title={t("sidePane.noWorkspaceTitle")}
        description={t("sidePane.noWorkspaceDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <EmptyState
      compact
      data-testid={`side-pane-placeholder-${tab}`}
      icon={<Icon className="size-4" />}
      title={
        tab === "files"
          ? t("sidePane.filesEmptyTitle")
          : t("sidePane.changesEmptyTitle")
      }
      description={
        tab === "files"
          ? t("sidePane.filesEmptyDescription", {
              name: executionRoot.workspaceName,
            })
          : t("sidePane.changesEmptyDescription", {
              name: executionRoot.workspaceName,
            })
      }
      action={
        <StatusBadge
          tone="neutral"
          title={executionRoot.executionPath}
          className="max-w-full gap-1.5 px-2 py-1 font-normal"
        >
          <span className="truncate">{executionRoot.workspaceName}</span>
          {executionRoot.isGitRepo && executionRoot.gitBranch ? (
            <>
              <span className="text-subtle-foreground">/</span>
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate font-mono">
                {executionRoot.gitBranch}
              </span>
            </>
          ) : (
            <>
              <span className="text-subtle-foreground">·</span>
              <span className="shrink-0">{t("sidePane.plainFolderHint")}</span>
            </>
          )}
        </StatusBadge>
      }
      className="min-h-0 flex-1"
    />
  );
}

// Right sibling rounded workspace sheet hosting Files and Changes tabs plus top-right Win/Linux caption controls.
export function WorkspaceSidePane({
  executionRoot,
  filesSlot,
  changesSlot,
}: WorkspaceSidePaneProps) {
  const { t } = useTranslation();
  const sidePaneTab = useLayoutStore((state) => state.sidePaneTab);
  const setSidePaneTab = useLayoutStore((state) => state.setSidePaneTab);
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  const shortcutLabel = formatShortcutKeys(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
  ).join("+");

  const tabOptions = [
    {
      value: "files" as const,
      label: t("sidePane.tabFiles"),
      icon: <FolderTree className="size-3.5 shrink-0" />,
      testId: "side-pane-tab-files",
    },
    {
      value: "changes" as const,
      label: t("sidePane.tabChanges"),
      icon: <GitCompareArrows className="size-3.5 shrink-0" />,
      testId: "side-pane-tab-changes",
    },
  ];

  const shellChrome = resolvePlatformShellChrome(platform);

  return (
    <aside
      data-testid="workspace-side-pane"
      aria-label={t("titlebar.toggleSidePane")}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border border-border-subtle bg-background text-foreground",
        shellChrome.sheetRadiusClass,
      )}
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 select-none">
        <SegmentedControl<SidePaneTab>
          value={sidePaneTab}
          onValueChange={setSidePaneTab}
          ariaLabel={t("titlebar.toggleSidePane")}
          size="sm"
          options={tabOptions}
        />

        {/* Native Tauri drag region spans the right sibling sheet header gap. */}
        <div data-tauri-drag-region className="h-full min-w-4 flex-1" />

        <div className="flex shrink-0 items-center gap-0.5">
          {executionRoot && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="side-pane-open-external-editor"
                    aria-label={t("sidePane.openInExternalEditor")}
                    onClick={() => {
                      void openInExternalEditor({
                        workspaceId: executionRoot.workspaceId,
                        worktreePath: executionRoot.worktreePath,
                      }).catch((error) => {
                        appToast.errorFromUnknown(
                          error,
                          "errors.openExternalEditorFailed",
                        );
                      });
                    }}
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <ExternalLink />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-sm">
                  {t("sidePane.openInExternalEditor")}
                </span>
              </TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="side-pane-close"
                  aria-label={t("sidePane.close")}
                  onClick={() => setSidePaneOpen(false)}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <PanelRightExpandedIcon />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-sm">
                {t("sidePane.close")} ({shortcutLabel})
              </span>
            </TooltipContent>
          </Tooltip>

          <WindowControls />
        </div>
      </header>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {sidePaneTab === "files"
          ? (filesSlot ?? (
              <SidePanePlaceholder tab="files" executionRoot={executionRoot} />
            ))
          : (changesSlot ?? (
              <SidePanePlaceholder
                tab="changes"
                executionRoot={executionRoot}
              />
            ))}
      </div>
    </aside>
  );
}
