/**
 * Renders the exit-barrier sections for running integrated terminals, in-flight local Git
 * writes, active CLI installer/upgrade tasks, and in-flight external MCP tool calls shared by
 * `ExitConfirmDialog` and `UpdateStatusDialog`.
 */

import type {
  ActiveInstallerTaskSummary,
  ActiveLocalGitWriteSummary,
  ActiveMcpToolCallSummary,
  ActiveTerminalSummary,
  InstallAction,
  LocalGitWriteKind,
} from "@pamu/contracts";
import { Download, GitBranch, Plug, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";
import { Separator } from "@/components/ui/separator";
import type { TranslationKey } from "@/i18n";

// Maps local Git mutation kinds to localized display label keys.
function localGitWriteKindKey(kind: LocalGitWriteKind): TranslationKey {
  switch (kind) {
    case "stage":
      return "exit.localGitWriteStage";
    case "unstage":
      return "exit.localGitWriteUnstage";
    case "commit":
      return "exit.localGitWriteCommit";
    case "switch_branch":
      return "exit.localGitWriteSwitchBranch";
    case "create_branch":
      return "exit.localGitWriteCreateBranch";
  }
}

// Maps CLI installer action verbs to localized label keys.
function installerActionKey(action: InstallAction): TranslationKey {
  if (action === "upgrade") return "exit.installerActionUpgrade";
  if (action === "uninstall") return "exit.installerActionUninstall";
  return "exit.installerActionInstall";
}

// Renders running integrated terminal sessions that will be reclaimed on confirmed exit.
function ExitTerminalsSection({
  activeTerminals,
}: {
  activeTerminals: readonly ActiveTerminalSummary[];
}) {
  const { t } = useTranslation();
  if (activeTerminals.length === 0) return null;

  return (
    <section
      data-testid="exit-terminals-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <Terminal className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeTerminalsHeading", { count: activeTerminals.length })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeTerminals.map((item) => (
          <div
            key={item.terminalId}
            data-testid={`exit-terminal-${item.terminalId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-mono text-ui-control font-medium text-card-foreground">
                {item.title}
              </span>
              <span className="truncate text-ui-xs text-muted-foreground">
                {item.workspaceName ?? item.workspaceId}
              </span>
            </div>
            <StatusBadge tone="warning" className="shrink-0 font-normal">
              {t("exit.terminalStatusRunning")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Renders in-flight local Git writes (stage/unstage/commit/branch) blocking silent exit.
function ExitLocalGitWritesSection({
  activeLocalGitWrites,
}: {
  activeLocalGitWrites: readonly ActiveLocalGitWriteSummary[];
}) {
  const { t } = useTranslation();
  if (activeLocalGitWrites.length === 0) return null;

  return (
    <section
      data-testid="exit-local-git-writes-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <GitBranch className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeLocalGitWritesHeading", {
            count: activeLocalGitWrites.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeLocalGitWrites.map((item) => (
          <div
            key={item.operationId}
            data-testid={`exit-local-git-write-${item.operationId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-ui-control font-medium text-card-foreground">
                {item.detail
                  ? `${t(localGitWriteKindKey(item.kind))}: ${item.detail}`
                  : t(localGitWriteKindKey(item.kind))}
              </span>
              <span className="truncate text-ui-xs text-muted-foreground">
                {item.workspaceName ?? item.workspaceId}
              </span>
            </div>
            <StatusBadge tone="warning" className="shrink-0 font-normal">
              {t("exit.localGitWriteStatus")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Renders in-flight external MCP tool calls blocking silent exit (idle MCP servers are omitted).
function ExitMcpToolCallsSection({
  activeMcpToolCalls,
}: {
  activeMcpToolCalls: readonly ActiveMcpToolCallSummary[];
}) {
  const { t } = useTranslation();
  if (activeMcpToolCalls.length === 0) return null;

  return (
    <section
      data-testid="exit-mcp-tool-calls-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <Plug className="size-3.5 text-info" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeMcpToolCallsHeading", {
            count: activeMcpToolCalls.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeMcpToolCalls.map((item) => (
          <div
            key={item.callId}
            data-testid={`exit-mcp-tool-call-${item.callId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-mono text-ui-control font-medium text-card-foreground">
                {item.toolName}
              </span>
              <span className="truncate text-ui-xs text-muted-foreground">
                {item.serverName}
              </span>
            </div>
            <StatusBadge tone="info" className="shrink-0 font-normal">
              {t("exit.mcpToolCallStatus")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Renders active or queued CLI install/upgrade/uninstall tasks blocking silent exit.
function ExitInstallerTasksSection({
  activeInstallerTasks,
}: {
  activeInstallerTasks: readonly ActiveInstallerTaskSummary[];
}) {
  const { t } = useTranslation();
  if (activeInstallerTasks.length === 0) return null;

  return (
    <section
      data-testid="exit-installer-tasks-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <Download className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeInstallerTasksHeading", {
            count: activeInstallerTasks.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeInstallerTasks.map((item) => (
          <div
            key={item.taskId}
            data-testid={`exit-installer-task-${item.taskId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-ui-control font-medium text-card-foreground">
                {item.displayName}
              </span>
              <span className="truncate text-ui-xs text-muted-foreground">
                {t(installerActionKey(item.action))}
              </span>
            </div>
            <StatusBadge
              tone={item.stage === "queued" ? "warning" : "info"}
              className="shrink-0 font-normal"
            >
              {item.stage === "queued"
                ? t("exit.installerStatusQueued")
                : t("exit.installerStatusRunning")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Composes the four exit-barrier sections with clean separators when preceded by earlier work.
export function ExitExtraWorkSections({
  hasPriorWork,
  activeTerminals = [],
  activeLocalGitWrites = [],
  activeMcpToolCalls = [],
  activeInstallerTasks = [],
}: {
  hasPriorWork: boolean;
  activeTerminals?: readonly ActiveTerminalSummary[];
  activeLocalGitWrites?: readonly ActiveLocalGitWriteSummary[];
  activeMcpToolCalls?: readonly ActiveMcpToolCallSummary[];
  activeInstallerTasks?: readonly ActiveInstallerTaskSummary[];
}) {
  const beforeLocalGit = hasPriorWork || activeTerminals.length > 0;
  const beforeMcp = beforeLocalGit || activeLocalGitWrites.length > 0;
  const beforeInstaller = beforeMcp || activeMcpToolCalls.length > 0;

  return (
    <>
      {hasPriorWork && activeTerminals.length > 0 && <Separator />}
      <ExitTerminalsSection activeTerminals={activeTerminals} />

      {beforeLocalGit && activeLocalGitWrites.length > 0 && <Separator />}
      <ExitLocalGitWritesSection activeLocalGitWrites={activeLocalGitWrites} />

      {beforeMcp && activeMcpToolCalls.length > 0 && <Separator />}
      <ExitMcpToolCallsSection activeMcpToolCalls={activeMcpToolCalls} />

      {beforeInstaller && activeInstallerTasks.length > 0 && <Separator />}
      <ExitInstallerTasksSection activeInstallerTasks={activeInstallerTasks} />
    </>
  );
}
