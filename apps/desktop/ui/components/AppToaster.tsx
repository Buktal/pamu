/**
 * Floating `@base-ui/react/toast` provider and viewport mounted at the desktop shell root (ADR 0010).
 * Flushes buffered startup notifications on mount and renders non-layout-shifting semantic toasts.
 */
import { Toast } from "@base-ui/react/toast";
import { cn } from "cn";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { extractErrorMessage } from "@/i18n";
import {
  type AppToastData,
  appToastManager,
  mountToastHost,
  type NoticeErrorKey,
  TOAST_DEFAULT_TIMEOUT_MS,
  unmountToastHost,
} from "@/state/toast";

// Resolves the final localized description for a toast entry at render time.
export function resolveToastDescription(
  description: ReactNode,
  data: AppToastData | undefined,
  t: (key: NoticeErrorKey) => string,
): ReactNode {
  if (data?.tone !== "error") return description;
  if (data.failureEnvelope !== undefined) {
    const localized = extractErrorMessage(data.failureEnvelope);
    if (localized) return localized;
  }
  if (typeof description === "string" && description.length > 0) {
    return description;
  }
  return data.errorKey ? t(data.errorKey) : "";
}

// Renders all active Base UI toasts inside a fixed bottom-right portal viewport with zero layout shift.
function AppToastList() {
  const { t } = useTranslation();
  const { toasts } = Toast.useToastManager<AppToastData>();

  return (
    <Toast.Portal>
      <Toast.Viewport
        aria-label={t("errors.notificationsRegion")}
        className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-88 max-w-[calc(100vw-2rem)] flex-col gap-2 outline-none"
      >
        {toasts.map((toast) => {
          const tone = toast.data?.tone ?? "info";
          const isError = tone === "error";
          const isSuccess = tone === "success";
          const resolvedDescription = resolveToastDescription(
            toast.description,
            toast.data,
            t,
          );

          return (
            <Toast.Root
              key={toast.id}
              toast={toast}
              data-testid={isError ? "app-toast-error" : "status-notice-banner"}
              className={cn(
                "pointer-events-auto flex items-start justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 shadow-sm transition-all duration-150",
                "data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0",
                "data-[ending-style]:translate-y-2 data-[ending-style]:opacity-0",
                isError &&
                  "border-destructive bg-destructive-surface text-destructive-surface-foreground",
                isSuccess &&
                  "border-success bg-success-surface text-success-surface-foreground",
                !isError &&
                  !isSuccess &&
                  "border-border bg-popover text-popover-foreground",
              )}
            >
              <Toast.Content className="flex min-w-0 flex-1 items-start gap-2.5">
                {isError ? (
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                ) : isSuccess ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                ) : (
                  <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {isError && (
                    <Toast.Title className="text-sm font-semibold">
                      {t("errors.title")}
                    </Toast.Title>
                  )}
                  <Toast.Description className="text-sm whitespace-pre-wrap break-words">
                    {resolvedDescription}
                  </Toast.Description>
                  {toast.data?.action && (
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          toast.data?.action?.onClick();
                          appToastManager.close(toast.id);
                        }}
                        className="inline-flex h-6 items-center rounded-md border border-border bg-surface px-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        {toast.data.action.label}
                      </button>
                    </div>
                  )}
                </div>
              </Toast.Content>
              <Toast.Close
                aria-label={t("errors.dismiss")}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md opacity-75 transition-colors hover:bg-surface-hover hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
