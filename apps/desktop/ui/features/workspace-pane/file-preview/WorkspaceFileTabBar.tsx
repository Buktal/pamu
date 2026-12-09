/**
 * Compact horizontal multi-file tab strip built on `ClosableTabs` at the top of the workspace file preview/editor pane.
 * Displays file icons, basenames, unsaved dirty dots, conflict/missing/error status markers, and sibling
 * accessible close controls with roving keyboard tab navigation.
 */
import { AlertCircle, AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { extractPathBasename } from "@/features/workspaces";
import type { WorkspaceFileTabState } from "../file-editor/fileEditorModel";

export interface WorkspaceFileTabBarProps {
  tabs: readonly WorkspaceFileTabState[];
  activeTabPath: string | null;
  onSelectTab: (relativePath: string) => void;
  onCloseTab: (relativePath: string) => void;
}

// Renders one keyboard-navigable file tab item alongside a sibling close button.
function WorkspaceFileTabItem({
  tab,
  selected,
  onClose,
}: {
  tab: WorkspaceFileTabState;
  selected: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const name = extractPathBasename(tab.relativePath);
  const { editState } = tab;

  return (
    <ClosableTabItem
      value={tab.relativePath}
      selected={selected}
      title={tab.relativePath}
      tabTestId={`file-tab-${tab.relativePath}`}
      closeTestId={`file-tab-close-${tab.relativePath}`}
      closeAriaLabel={t("files.closeFileTab", { name })}
      onClose={onClose}
      className="max-w-48"
    >
      <WorkspaceFileIcon
        name={name}
        kind="file"
        className="size-3.5 shrink-0"
      />
      <span className="truncate">{name}</span>
      {editState.kind === "save_error" && (
        <AlertCircle
          aria-label={t("files.tabSaveErrorIndicator")}
          data-testid="file-tab-error-indicator"
          className="size-3 shrink-0 text-destructive"
        />
      )}
      {editState.kind === "conflict" && (
        <AlertTriangle
          aria-label={t("files.tabConflictIndicator")}
          data-testid="file-tab-conflict-indicator"
          className="size-3 shrink-0 text-warning"
        />
      )}
      {editState.kind === "missing" && (
        <AlertTriangle
          aria-label={t("files.tabMissingIndicator")}
          data-testid="file-tab-missing-indicator"
          className="size-3 shrink-0 text-warning"
        />
      )}
      {tab.dirty && (
        <>
          <span
            aria-hidden="true"
            title={t("files.tabUnsavedIndicator")}
            data-testid="file-tab-dirty-dot"
            className="size-1.5 shrink-0 rounded-full bg-info"
          />
          <span className="sr-only">{t("files.tabUnsavedIndicator")}</span>
        </>
      )}
    </ClosableTabItem>
  );
}

// Horizontal scrollable strip listing all currently open workspace file tabs.
export function WorkspaceFileTabBar({
  tabs,
  activeTabPath,
  onSelectTab,
  onCloseTab,
}: WorkspaceFileTabBarProps) {
  const { t } = useTranslation();

  if (tabs.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="workspace-file-tab-bar"
      className="flex h-9 shrink-0 items-center border-b border-border-subtle bg-panel px-2 select-none"
    >
      <ClosableTabs
        value={activeTabPath}
        onValueChange={onSelectTab}
        ariaLabel={t("files.openTabsAriaLabel")}
        className="flex-1"
        listClassName="w-full overflow-x-auto"
      >
        {tabs.map((tab) => (
          <WorkspaceFileTabItem
            key={tab.relativePath}
            tab={tab}
            selected={tab.relativePath === activeTabPath}
            onClose={() => onCloseTab(tab.relativePath)}
          />
        ))}
      </ClosableTabs>
    </div>
  );
}
