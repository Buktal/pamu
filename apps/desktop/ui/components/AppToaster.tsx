/**
 * Floating `@base-ui/react/toast` provider and viewport mounted at the desktop shell root (ADR 0010).
 * Flushes buffered startup notifications on mount and renders non-layout-shifting semantic toasts.
 */
import { Toast } from "@base-ui/react/toast";
import { cn } from "cn";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Info,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { extractErrorMessage, formatCommandFailureParts } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  type AppToastData,
  appToastManager,
  mountToastHost,
  type NoticeErrorKey,
  type NoticeInfoKey,
  TOAST_DEFAULT_TIMEOUT_MS,
  unmountToastHost,
} from "@/state/toast";

// Resolves the concise localized summary (without expanding dynamic diagnostic detail inline).
export function resolveToastDescription(
  description: ReactNode,
  data: AppToastData | undefined,
  t: (
    key: NoticeErrorKey | NoticeInfoKey,
    options?: Record<string, string | number>,
  ) => string,
): ReactNode {
  if (data?.tone === "info" && data.infoKey) {
    return typeof description === "string" && description.length > 0
      ? description
      : data.infoParams
        ? t(data.infoKey, data.infoParams)
        : t(data.infoKey);
  }
  if (data?.tone !== "error") return description;
  if (data.failureEnvelope !== undefined) {
    const localized = data.failureEnvelope.detail?.trim()
      ? formatCommandFailureParts(data.failureEnvelope).message
      : extractErrorMessage(data.failureEnvelope);
    if (localized) return localized;
  }
  if (typeof description === "string" && description.length > 0) {
    return description;
  }
  return data.errorKey ? t(data.errorKey) : "";
}

// Expandable monospace detail drawer and one-click copy action for structured error toasts.
function ToastErrorDetailPanel({
  summary,
  detail,
  errorId,
}: {
  summary: string;
  detail: string;
  errorId: string;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, copy] = useCopyFeedback(1500);

  const handleCopy = () => {
    const parts = [summary, detail];
    if (errorId) parts.push(errorId);
    void copy(parts.filter(Boolean).join("\n"));
  };

  return (
    <div className="flex flex-col gap-1.5 pt-1">
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="app-toast-toggle-detail"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <ChevronUp className="size-3" />
          ) : (
            <ChevronDown className="size-3" />
          )}
          <span>
            {t(expanded ? "errors.collapseDetail" : "errors.expandDetail")}
          </span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="app-toast-copy-detail"
          onClick={handleCopy}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{t(copied ? "errors.copiedDetail" : "errors.copyDetail")}</span>
        </Button>
      </div>
      {expanded && (
        <pre className="max-h-40 overflow-auto rounded-lg border border-destructive/20 bg-surface-recessed p-2 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
          {detail}
          {errorId ? `\n${errorId}` : ""}
        </pre>
      )}
    </div>
  );
}

// Renders all active Base UI toasts inside a fixed bottom-right portal viewport with zero layout shift.
function AppToastList() {
  const { t } = useTranslation();
  const { toasts } = Toast.useToastManager<AppToastData>();

  return (
    <Toast.Portal>
      <Toast.Viewport
        aria-label={t("errors.notificationsRegion")}
        className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-88 max-w-[calc(100vw-2rem)] flex-col gap-2 outline-none"
      >
        {toasts.map((toast) => {
          const tone = toast.data?.tone ?? "info";
          const isError = tone === "error";
          const isSuccess = tone === "success";
          const resolvedDescription = resolveToastDescription(
            toast.description,
            toast.data,
            (key, options) => (options ? t(key, options) : t(key)),
          );
          const errorDetail =
            isError && toast.data?.failureEnvelope?.detail?.trim()
              ? toast.data.failureEnvelope.detail.trim()
              : null;

          return (
            <Toast.Root
              key={toast.id}
              toast={toast}
              data-testid={isError ? "app-toast-error" : "status-notice-banner"}
              className={cn(
                "pamu-toast-root pointer-events-auto flex items-start justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 shadow-md",
                isError &&
                  "border-destructive/35 bg-toast-destructive text-destructive-surface-foreground",
                isSuccess &&
                  "border-success/35 bg-toast-success text-success-surface-foreground",
                !isError &&
                  !isSuccess &&
                  "border-border bg-toast text-popover-foreground",
              )}
            >
              <Toast.Content className="flex min-w-0 flex-1 items-start gap-2.5">
                {isError ? (
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive-surface-foreground" />
                ) : isSuccess ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-surface-foreground" />
                ) : (
                  <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {isError && !resolvedDescription && (
                    <Toast.Title className="text-sm font-semibold">
                      {t("errors.title")}
                    </Toast.Title>
                  )}
                  <Toast.Description className="text-sm whitespace-pre-wrap wrap-break-word">
                    {resolvedDescription}
                  </Toast.Description>
                  {errorDetail && (
                    <ToastErrorDetailPanel
                      summary={
                        typeof resolvedDescription === "string"
                          ? resolvedDescription
                          : ""
                      }
                      detail={errorDetail}
                      errorId={toast.data?.failureEnvelope?.errorId ?? ""}
                    />
                  )}
                  {toast.data?.action && (
                    <div className="pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          toast.data?.action?.onClick();
                          appToastManager.close(toast.id);
                        }}
                      >
                        {toast.data.action.label}
                      </Button>
                    </div>
                  )}
                </div>
              </Toast.Content>
              <Toast.Close
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("errors.dismiss")}
                    className="shrink-0 opacity-75 hover:opacity-100"
                  />
                }
              >
                <X className="size-3.5" />
              </Toast.Close>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

// Root Base UI Toast provider wrapping the desktop shell so toasts float cleanly over all sheets.
export function AppToaster({ children }: { children: ReactNode }) {
  // Runs after child `<Toast.Provider>` subscribes to `appToastManager`, so buffered startup toasts never drop.
  useEffect(() => {
    mountToastHost();
    return () => {
      unmountToastHost();
    };
  }, []);

  return (
    <Toast.Provider
      toastManager={appToastManager}
      timeout={TOAST_DEFAULT_TIMEOUT_MS}
      limit={4}
    >
      {children}
      <AppToastList />
    </Toast.Provider>
  );
}
