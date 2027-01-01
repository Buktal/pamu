/**
 * Right-pane container pairing `BrowserToolbar`, picker guidance, empty/error states, and the
 * measured DOM stage occupied by a native Tauri child WebView.
 */

import { AlertCircle, Globe, MousePointerClick } from "lucide-react";
import { useTranslation } from "react-i18next";
import { revealWorkspacePath } from "@/agent/shell";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { ShortcutKbd } from "@/components/FormField";
import { openFileLayoutTabIfAllowed } from "@/features/workspace/file-preview";
import { DEFAULT_BROWSER_URL } from "@/lib/browser-preview";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { appToast, type BrowserSidePaneTab } from "@/state";
import { BrowserToolbar } from "./BrowserToolbar";
import { useBrowserPaneController } from "./useBrowserPaneController";

export interface BrowserPreviewPaneProps {
  tab: BrowserSidePaneTab;
}

// Renders one right-pane built-in browser tab bound to a native child WebView stage.
export function BrowserPreviewPane({ tab }: BrowserPreviewPaneProps) {
  const { t } = useTranslation();
  const sourceFile = tab.sourceFile ?? null;
  const handleViewSource = sourceFile
    ? () => {
        const rootKey = buildExecutionRootKey(
          sourceFile.workspaceId,
          sourceFile.worktreePath,
        );
        openFileLayoutTabIfAllowed({
          rootKey,
          workspaceId: sourceFile.workspaceId,
          worktreePath: sourceFile.worktreePath,
          relativePath: sourceFile.relativePath,
        });
      }
    : undefined;
  const handleRevealFile = sourceFile
    ? () => {
        void revealWorkspacePath({
          workspaceId: sourceFile.workspaceId,
          worktreePath: sourceFile.worktreePath,
          relativePath: sourceFile.relativePath,
        }).catch((error) => {
          appToast.errorFromUnknown(error, "errors.revealPathFailed");
        });
      }
    : undefined;
  const ctrl = useBrowserPaneController(tab, {
    onViewSource: handleViewSource,
    onRevealFile: handleRevealFile,
  });
  const isBlank = tab.url === DEFAULT_BROWSER_URL;
  const canInteractWithPage = !isBlank && ctrl.errorMessage === null;

  return (
    <section
      data-testid="browser-preview-pane"
      aria-label={tab.title}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <BrowserToolbar
        addressDraft={ctrl.addressDraft}
        addressError={ctrl.addressError}
        canInteractWithPage={canInteractWithPage}
        canGoBack={tab.canGoBack}
        canGoForward={tab.canGoForward}
        isLoading={tab.isLoading}
        isPickingElement={ctrl.isPickingElement}
        onAddressChange={ctrl.setAddressDraft}
        onSubmitAddress={ctrl.submitAddress}
        onResetAddress={ctrl.resetAddress}
        onGoBack={ctrl.goBack}
        onGoForward={ctrl.goForward}
        onReload={ctrl.reload}
        onStop={ctrl.stop}
        onTogglePicker={ctrl.toggleElementPicker}
        onOpenExternal={ctrl.openCurrentExternal}
        onViewSource={handleViewSource}
        onRevealFile={handleRevealFile}
        onOpenNativeMoreMenu={ctrl.openNativeMoreMenu}
      />

      {ctrl.isPickingElement && (
        <div
          data-testid="browser-picker-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-info/25 bg-info-surface px-3 py-1.5 text-xs text-info-surface-foreground"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <MousePointerClick className="size-3.5 shrink-0" />
            <span className="truncate">
              {t("browserPreview.pickerActiveHint")}
            </span>
            <ShortcutKbd className="h-4 border-0 bg-info/15 px-1 font-mono text-xs text-info-surface-foreground">
              Esc
            </ShortcutKbd>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={ctrl.toggleElementPicker}
            className="shrink-0 text-info-surface-foreground"
          >
            {t("browserPreview.cancelPickElement")}
          </Button>
        </div>
      )}

      <div
        ref={ctrl.viewportRef}
        data-testid="browser-native-viewport"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        {ctrl.errorMessage ? (
          <EmptyState
            compact
            data-testid="browser-preview-error"
            icon={
              <AlertCircle className="size-4 text-destructive-surface-foreground" />
            }
            title={t("browserPreview.errorTitle")}
            description={ctrl.errorMessage}
            action={
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={ctrl.retry}
                >
                  {t("browserPreview.retry")}
                </Button>
                {!isBlank && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={ctrl.openCurrentExternal}
                  >
                    {t("browserPreview.openInSystemBrowser")}
                  </Button>
                )}
              </div>
            }
            className="min-h-0 flex-1"
          />
        ) : isBlank ? (
          <EmptyState
            compact
            data-testid="browser-preview-empty"
            icon={<Globe className="size-4" />}
            title={t("browserPreview.emptyTitle")}
            description={t("browserPreview.emptyDescription")}
            className="min-h-0 flex-1"
          />
        ) : null}
      </div>
    </section>
  );
}
