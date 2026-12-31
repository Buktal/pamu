/**
 * Compact Run/Stop split button and Workspace Scripts popover mounted in `TitleBar`
 * next to the terminal toggle. Primary half starts or stops the active script; chevron
 * opens a popover listing all discovered scripts, their live running state, and `Configure scripts...`.
 */
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type {
  ResolvedWorkspaceScript,
  TerminalSessionInfo,
} from "@pamu/contracts";
import { cn } from "cn";
import { ChevronDown, Play, Settings, Square } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import {
  getExecutionRootTerminalState,
  useTerminalStore,
} from "@/features/terminal/terminalStore";
import {
  useWorkspaceScripts,
  useWorkspaceScriptsStore,
} from "@/features/workspace/scripts";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import type { TerminalExecutionRootRef } from "@/state";

export interface TitleBarScriptsMenuViewProps {
  scripts: readonly ResolvedWorkspaceScript[];
  activeScript: ResolvedWorkspaceScript | null;
  runningByScriptId: ReadonlyMap<string, TerminalSessionInfo>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRunScript: (script: ResolvedWorkspaceScript) => void;
  onStopSession: (terminalId: string) => void;
  onConfigure: () => void;
}

// Resolves which script the split button's primary half targets (running > selected > first).
export function resolvePrimaryScript(
  scripts: readonly ResolvedWorkspaceScript[],
  selectedScriptId: string | null,
  runningByScriptId: ReadonlyMap<string, TerminalSessionInfo>,
): ResolvedWorkspaceScript | null {
  if (selectedScriptId) {
    const selected = scripts.find((item) => item.id === selectedScriptId);
    if (selected && runningByScriptId.has(selected.id)) return selected;
  }
  const firstRunning = scripts.find((item) => runningByScriptId.has(item.id));
  if (firstRunning) return firstRunning;
  if (selectedScriptId) {
    const selected = scripts.find((item) => item.id === selectedScriptId);
    if (selected) return selected;
  }
  return scripts[0] ?? null;
}

// Renders one script row inside the Workspace Scripts popover with live running indicator and Stop pill.
function ScriptPopoverRow({
  script,
  runningSession,
  onRun,
  onStop,
}: {
  script: ResolvedWorkspaceScript;
  runningSession: TerminalSessionInfo | null;
  onRun: () => void;
  onStop: (terminalId: string) => void;
}) {
  const { t } = useTranslation();
  const isRunning = runningSession !== null;

  return (
    <div
      data-testid={`scripts-menu-row-${script.id}`}
      data-running={isRunning ? "true" : "false"}
      className={cn(
        "flex items-center gap-2 rounded-lg px-1.5 py-1 transition-colors",
        isRunning ? "bg-surface-recessed/70" : "hover:bg-hover",
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid={`scripts-menu-run-${script.id}`}
        onClick={onRun}
        className="h-auto min-w-0 flex-1 justify-start gap-2.5 px-1 py-1 text-left hover:bg-transparent"
      >
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-md",
            isRunning
              ? "bg-success-surface text-success-surface-foreground"
              : "text-muted-foreground",
          )}
        >
          <Play
            className={cn("size-3", isRunning && "fill-current")}
            aria-hidden="true"
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">
            {script.name}
          </span>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {script.command}
          </span>
        </span>
      </Button>
      {runningSession && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid={`scripts-menu-stop-${script.id}`}
          onClick={() => onStop(runningSession.terminalId)}
          className="h-6 shrink-0 rounded-md border-destructive/30 bg-destructive-surface px-2 text-xs font-medium text-destructive-surface-foreground hover:bg-destructive/15"
        >
          {t("workspaceScripts.stopAction")}
        </Button>
      )}
    </div>
  );
}

// Pure presentational Run/Stop split button and Workspace Scripts popover exported for tests.
export function TitleBarScriptsMenuView({
  scripts,
  activeScript,
  runningByScriptId,
  open,
  onOpenChange,
  onRunScript,
  onStopSession,
  onConfigure,
}: TitleBarScriptsMenuViewProps) {
  const { t } = useTranslation();
  const activeRunning = activeScript
    ? (runningByScriptId.get(activeScript.id) ?? null)
    : null;
  const isRunning = activeRunning !== null;

  const primaryLabel = activeScript
    ? isRunning
      ? t("workspaceScripts.stopNamed", { name: activeScript.name })
      : t("workspaceScripts.runNamed", { name: activeScript.name })
    : t("workspaceScripts.runDefault");

  const handlePrimaryClick = () => {
    if (activeRunning) {
      onStopSession(activeRunning.terminalId);
      return;
    }
    if (activeScript) {
      onRunScript(activeScript);
      return;
    }
    onConfigure();
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <div
        data-testid="titlebar-scripts-split-button"
        data-running={isRunning ? "true" : "false"}
        className={cn(
          "inline-flex h-7 shrink-0 items-center overflow-hidden rounded-lg border transition-colors",
          isRunning
            ? "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground"
            : "border-border bg-transparent text-foreground",
        )}
      >
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="titlebar-scripts-primary"
          aria-label={primaryLabel}
          onClick={handlePrimaryClick}
          className={cn(
            "h-full min-h-0 gap-1.5 rounded-none rounded-l-lg border-0 px-2 text-sm font-medium focus-visible:ring-inset",
            isRunning
              ? "text-destructive-surface-foreground hover:bg-destructive/15"
              : "text-foreground hover:bg-hover",
          )}
        >
          {isRunning ? (
            <Square
              className="size-3 shrink-0 fill-current"
              aria-hidden="true"
            />
          ) : (
            <Play className="size-3 shrink-0 fill-current" aria-hidden="true" />
          )}
          <span
            data-testid="titlebar-scripts-label"
            className="max-w-28 truncate @max-[620px]/titlebar:hidden"
          >
            {primaryLabel}
          </span>
        </Button>

        <span
          aria-hidden="true"
          className={cn(
            "h-3.5 w-px shrink-0",
            isRunning ? "bg-destructive/25" : "bg-border/80",
          )}
        />

        <PopoverPrimitive.Trigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="titlebar-scripts-menu-trigger"
              aria-label={t("workspaceScripts.menuTriggerAria")}
              className={cn(
                "h-full w-6 min-h-0 rounded-none rounded-r-lg border-0 px-0 focus-visible:ring-inset",
                isRunning
                  ? "text-destructive-surface-foreground hover:bg-destructive/15"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            />
          }
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </PopoverPrimitive.Trigger>
      </div>

      <AppPopoverContent
        align="end"
        side="bottom"
        sideOffset={4}
        data-testid="titlebar-scripts-popover"
        className="w-76 gap-1 p-1.5"
      >
        <div className="px-2 py-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {t("workspaceScripts.menuHeading")}
        </div>

        {scripts.length === 0 ? (
          <p
            data-testid="scripts-menu-empty"
            className="px-2 py-2.5 text-sm text-muted-foreground"
          >
            {t("workspaceScripts.emptyState")}
          </p>
        ) : (
          <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
            {scripts.map((script) => (
              <ScriptPopoverRow
                key={script.id}
                script={script}
                runningSession={runningByScriptId.get(script.id) ?? null}
                onRun={() => {
                  onOpenChange(false);
                  onRunScript(script);
                }}
                onStop={(terminalId) => onStopSession(terminalId)}
              />
            ))}
          </div>
        )}

        <div className="my-1 h-px bg-border" />

        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="scripts-menu-configure"
          onClick={() => {
            onOpenChange(false);
            onConfigure();
          }}
          className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-sm font-normal text-foreground hover:bg-hover"
        >
          <Settings
            className="size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <span>{t("workspaceScripts.configureAction")}</span>
        </Button>
      </AppPopoverContent>
    </PopoverPrimitive.Root>
  );
}

// Store-connected TitleBar Run/Stop split button bound to the active execution root.
export function TitleBarScriptsMenu({
  executionRoot,
}: {
  executionRoot: ExecutionRootContext;
}) {
  const [open, setOpen] = useState(false);
  const { rootKey, scripts, selectedScriptId } = useWorkspaceScripts(
    executionRoot.workspaceId,
    executionRoot.worktreePath,
  );
  const runScript = useWorkspaceScriptsStore((state) => state.runScript);
  const openConfigureDialog = useWorkspaceScriptsStore(
    (state) => state.openConfigureDialog,
  );
  const terminalSlice = useTerminalStore((state) =>
    getExecutionRootTerminalState(state.byRoot, rootKey),
  );
  const stopTerminalSession = useTerminalStore((state) => state.stopSession);

  const runningByScriptId = new Map<string, TerminalSessionInfo>();
  for (const tab of terminalSlice.tabs) {
    if (
      tab.scriptId &&
      (tab.status === "running" || tab.status === "starting")
    ) {
      runningByScriptId.set(tab.scriptId, tab);
    }
  }

  const activeScript = resolvePrimaryScript(
    scripts,
    selectedScriptId,
    runningByScriptId,
  );

  const terminalRootRef: TerminalExecutionRootRef = {
    workspaceId: executionRoot.workspaceId,
    workspaceName: executionRoot.workspaceName,
    worktreePath: executionRoot.worktreePath,
    rootKey: executionRoot.rootKey,
  };

  return (
    <TitleBarScriptsMenuView
      scripts={scripts}
      activeScript={activeScript}
      runningByScriptId={runningByScriptId}
      open={open}
      onOpenChange={setOpen}
      onRunScript={(script) =>
        void runScript({
          workspaceId: executionRoot.workspaceId,
          workspaceName: executionRoot.workspaceName,
          worktreePath: executionRoot.worktreePath,
          executionRoot: terminalRootRef,
          script,
        })
      }
      onStopSession={(terminalId) => {
        if (!rootKey) return;
        void stopTerminalSession(rootKey, terminalId);
      }}
      onConfigure={() =>
        openConfigureDialog({
          workspaceId: executionRoot.workspaceId,
          workspaceName: executionRoot.workspaceName,
          worktreePath: executionRoot.worktreePath,
        })
      }
    />
  );
}
