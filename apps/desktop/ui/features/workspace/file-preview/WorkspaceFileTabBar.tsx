/** Compact keyboard-navigable read-only file tabs with independent close actions. */
import { AlertCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { FileTreeToggleButton } from "@/features/workspace/file-tree/FileTreeToggleButton";
import type { WorkspaceFilePreviewTab } from "./filePreviewStore";

export interface WorkspaceFileTabBarProps {
  tabs: readonly WorkspaceFilePreviewTab[];
  activeTabPath: string | null;
  fileTreeCollapsed: boolean;
  onToggleFileTree: () => void;
  onSelectTab: (relativePath: string) => void;
  onCloseTab: (relativePath: string) => void;
}

// Renders a scrollable tab strip with roving keyboard navigation and read-error indicators.
export function WorkspaceFileTabBar({
  tabs,
  activeTabPath,
  fileTreeCollapsed,
  onToggleFileTree,
  onSelectTab,
  onCloseTab,
}: WorkspaceFileTabBarProps) {
  const { t } = useTranslation();
  if (tabs.length === 0) return null;
  return (
    <div
      data-testid="workspace-file-tab-bar"
      className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border-subtle bg-background px-2 select-none"
    >
      <FileTreeToggleButton
        collapsed={fileTreeCollapsed}
        onToggle={onToggleFileTree}
      />
      <ClosableTabs
        value={activeTabPath}
        onValueChange={onSelectTab}
        ariaLabel={t("files.openTabsAriaLabel")}
        className="flex-1"
        listClassName="pamu-scrollbar-hidden w-full overflow-x-auto"
      >
        {tabs.map((tab) => {
          const segments = tab.relativePath.split("/");
          const name = segments[segments.length - 1];
          return (
            <ClosableTabItem
              key={tab.relativePath}
              value={tab.relativePath}
              selected={tab.relativePath === activeTabPath}
              title={tab.relativePath}
              tabTestId={`file-tab-${tab.relativePath}`}
              closeTestId={`file-tab-close-${tab.relativePath}`}
              closeAriaLabel={t("files.closeFileTab", { name })}
              onClose={() => onCloseTab(tab.relativePath)}
              leading={
                <WorkspaceFileIcon
                  name={name}
                  kind="file"
                  className="size-3.5 shrink-0"
                />
              }
              trailing={
                tab.status.kind === "error" ? (
                  <AlertCircle
                    aria-label={t("files.previewErrorTitle")}
                    data-testid="file-tab-error-indicator"
                    className="size-3 shrink-0 text-destructive-surface-foreground"
                  />
                ) : undefined
              }
              className="max-w-48"
            >
              {name}
            </ClosableTabItem>
          );
        })}
      </ClosableTabs>
    </div>
  );
}
