/**
 * Renders top-of-canvas confirmation notice and recoverable error banners driven by `useNoticeStore`.
 */
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useNoticeStore } from "@/state";

// Displays dismissible confirmation and recoverable error banners beneath the window title bar.
export function ShellNoticeBanners() {
  const { t } = useTranslation();
  const errorKey = useNoticeStore((state) => state.errorKey);
  const errorMessage = useNoticeStore((state) => state.errorMessage);
  const noticeMessage = useNoticeStore((state) => state.noticeMessage);
  const dismissError = useNoticeStore((state) => state.dismissError);
  const dismissNotice = useNoticeStore((state) => state.dismissNotice);
  const visibleError = errorMessage ?? (errorKey ? t(errorKey) : null);

  return (
    <>
      {noticeMessage && (
        <div
          data-testid="status-notice-banner"
          role="status"
          className="shrink-0 px-8 pt-2"
        >
          <div className="flex items-center justify-between gap-3 rounded-lg border border-success bg-success-surface px-3.5 py-2 text-ui-sm text-success-surface-foreground">
            <div className="flex min-w-0 items-center gap-2">
              <CheckCircle2 className="size-4 shrink-0 text-success" />
              <span className="min-w-0 truncate">{noticeMessage}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={dismissNotice}
              className="shrink-0 text-success-surface-foreground hover:bg-surface-hover"
            >
              <X />
            </Button>
          </div>
        </div>
      )}

      {visibleError && (
        <div className="shrink-0 px-8 pt-2">
          <Alert
            variant="destructive"
            className="flex items-start justify-between gap-3 rounded-lg border-destructive bg-destructive-surface text-destructive-surface-foreground"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold">
                  {t("errors.title")}
                </AlertTitle>
                <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
                  {visibleError}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={dismissError}
              className="shrink-0 text-destructive-surface-foreground hover:bg-surface-hover"
            >
              <X />
            </Button>
          </Alert>
        </div>
      )}
    </>
  );
}
