/**
 * Loading skeleton and destructive retry alerts for the desktop sidebar workspace/thread queries.
 * Keeps reserved `h-8` row heights during initial load and fits compact retry alerts within the narrow sidebar rail.
 */

import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";

const SKELETON_GROUPS = [
  {
    id: "group-0",
    headerWidth: "w-28",
    threads: [
      { id: "group-0-thread-0", width: "w-3/4" },
      { id: "group-0-thread-1", width: "w-2/3" },
    ],
  },
  {
    id: "group-1",
    headerWidth: "w-24",
    threads: [
      { id: "group-1-thread-0", width: "w-4/5" },
      { id: "group-1-thread-1", width: "w-3/5" },
    ],
  },
] as const;

// Renders reserved workspace and thread skeleton rows while initial sidebar queries are loading.
export function SidebarLoadingSkeleton() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-busy="true"
      data-testid="sidebar-loading-skeleton"
      className="flex flex-col gap-3 pb-2"
    >
      <span className="sr-only">{t("sidebar.loadingWorkspaces")}</span>
      {SKELETON_GROUPS.map((group) => (
        <div key={group.id} className="flex flex-col gap-0.5">
          <div
            aria-hidden="true"
            className="mr-1.5 ml-2.5 flex h-8 min-w-0 items-center gap-2 rounded-lg px-2.5"
          >
            <div className="size-4 shrink-0 rounded bg-surface/80 animate-pulse motion-reduce:animate-none" />
            <div
              className={cn(
                "h-3.5 rounded bg-surface/80 animate-pulse motion-reduce:animate-none",
                group.headerWidth,
              )}
            />
          </div>
          {group.threads.map((threadRow) => (
            <div
              key={threadRow.id}
              aria-hidden="true"
              className="mr-1.5 ml-2.5 flex h-8 min-w-0 items-center pr-2.5 pl-8"
            >
              <div
                className={cn(
                  "h-3.5 rounded bg-surface/80 animate-pulse motion-reduce:animate-none",
                  threadRow.width,
                )}
              />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// Renders a compact destructive alert with a Retry action sized for the narrow sidebar scroll viewport.
export function SidebarQueryErrorAlert({
  testId,
  description,
  onRetry,
  className,
}: {
  testId: string;
  description: string;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={cn("mr-1.5 ml-2.5 min-w-0", className)}>
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid={testId}
        description={description}
        className="items-center"
        action={
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={`${testId}-retry`}
            onClick={onRetry}
          >
            {t("common.retry")}
          </Button>
        }
      />
    </div>
  );
}
