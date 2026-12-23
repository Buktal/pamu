/**
 * Three-way standard ACP authentication panel (`agent` / `terminal` / `env_var`) for all ACP instances
 * (official ACP Registry agents and custom local ACP agents).
 * Clearly decouples "CLI installed & launchable" from "Account authentication required",
 * handles native ACP `authenticate(methodId)`, Pamu integrated terminal handoff,
 * and zero-echo `env_var` secret submission stored strictly in Pamu's encrypted secrets store.
 */
import type {
  AcpAuthenticateResult,
  AcpAuthMethodInfo,
  AcpTerminalAuthCommand,
  ProviderEnvVarPatch,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  Copy,
  KeyRound,
  LogIn,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  authenticateAcpInstance,
  prepareAcpTerminalAuth,
} from "@/agent/marketplace";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { extractErrorMessage } from "@/i18n";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { type TerminalExecutionRootRef, useWorkbenchSyncStore } from "@/state";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface AcpAuthMethodsPanelProps {
  instanceState: ProviderInstanceState;
  terminalRoot?: TerminalExecutionRootRef | null;
  onUpdateInstance: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onRecheck: (instanceId: string) => Promise<void>;
  onAuthenticate?: (params: {
    instanceId: string;
    methodId: string;
  }) => Promise<AcpAuthenticateResult>;
  onPrepareTerminalAuth?: (params: {
    instanceId: string;
    methodId: string;
  }) => Promise<AcpTerminalAuthCommand>;
  onWriteTerminal?: (params: {
    terminalId: string;
    data: string;
  }) => Promise<void>;
}

// Constructs an UpdateProviderInstanceInput that stores one sensitive env_var secret while preserving existing vars.
export function buildEnvVarSecretUpdateInput(
  instance: ProviderInstanceConfig,
  envVarName: string,
  secretValue: string,
): UpdateProviderInstanceInput {
  const preserved: ProviderEnvVarPatch[] = instance.environment
    .filter((entry) => entry.name !== envVarName)
    .map((entry) =>
      entry.sensitive
        ? { name: entry.name, sensitive: true, secret: { action: "keep" } }
        : { name: entry.name, sensitive: false, value: entry.value ?? "" },
    );
  preserved.push({
    name: envVarName,
    sensitive: true,
    secret: { action: "set", value: secretValue },
  });
  return {
    id: instance.id,
    environment: preserved,
  };
}

// Executes the `agent` authentication method and returns a clean success/error status.
export async function runAgentAuthFlow(params: {
  instanceId: string;
  methodId: string;
  authenticate: (req: {
    instanceId: string;
    methodId: string;
  }) => Promise<AcpAuthenticateResult>;
  recheck: (instanceId: string) => Promise<void>;
}): Promise<AcpAuthenticateResult> {
  const result = await params.authenticate({
    instanceId: params.instanceId,
    methodId: params.methodId,
  });
  await params.recheck(params.instanceId);
  return result;
}

// Prepares an ACP `terminal` auth command and hands it off to Pamu's integrated terminal drawer when a workspace root is bound.
export async function runTerminalAuthHandoff(params: {
  instanceId: string;
  methodId: string;
  terminalRoot: TerminalExecutionRootRef | null;
  prepareTerminalAuth: (req: {
    instanceId: string;
    methodId: string;
  }) => Promise<AcpTerminalAuthCommand>;
  createTerminalTab: (
    target: TerminalExecutionRootRef,
  ) => Promise<{ terminalId: string } | null>;
  openTerminalDrawer: () => void;
  sendTerminalInput: (params: {
    terminalId: string;
    data: string;
  }) => Promise<void>;
}): Promise<{
  launched: boolean;
  command: AcpTerminalAuthCommand;
}> {
  const command = await params.prepareTerminalAuth({
    instanceId: params.instanceId,
    methodId: params.methodId,
  });
  if (params.terminalRoot) {
    const tab = await params.createTerminalTab(params.terminalRoot);
    if (tab) {
      params.openTerminalDrawer();
      await params.sendTerminalInput({
        terminalId: tab.terminalId,
        data: `${command.displayCommand}\n`,
      });
      return { launched: true, command };
    }
  }
  return { launched: false, command };
}

// Renders one structured ACP auth method card (`agent`, `terminal`, or `env_var`).
function AcpAuthMethodCard({
  method,
  instance,
  terminalRoot,
  onUpdateInstance,
  onRecheck,
  onAuthenticate,
  onPrepareTerminalAuth,
}: {
  method: AcpAuthMethodInfo;
  instance: ProviderInstanceConfig;
  terminalRoot: TerminalExecutionRootRef | null;
  onUpdateInstance: AcpAuthMethodsPanelProps["onUpdateInstance"];
  onRecheck: (instanceId: string) => Promise<void>;
  onAuthenticate: NonNullable<AcpAuthMethodsPanelProps["onAuthenticate"]>;
  onPrepareTerminalAuth: NonNullable<
    AcpAuthMethodsPanelProps["onPrepareTerminalAuth"]
  >;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [terminalState, setTerminalState] = useState<{
    launched: boolean;
    command: AcpTerminalAuthCommand;
  } | null>(null);
  const [secretInput, setSecretInput] = useState("");

  const envVarName = method.envVarName ?? method.id;

  // Triggers native ACP `authenticate(methodId)` and refreshes instance probe status.
  const handleRunAgentAuth = async () => {
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      await runAgentAuthFlow({
        instanceId: instance.id,
        methodId: method.id,
        authenticate: onAuthenticate,
        recheck: onRecheck,
      });
      setSuccessMessage(t("marketplace.acpAuthAgentSuccess"));
    } catch (err) {
      setError(extractErrorMessage(err) || t("marketplace.acpAuthAgentFailed"));
    } finally {
      setBusy(false);
    }
  };

  // Prepares the controlled terminal login command and launches it in Pamu's integrated terminal drawer.
  const handleLaunchTerminalAuth = async () => {
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const prepared = await onPrepareTerminalAuth({
        instanceId: instance.id,
        methodId: method.id,
      });
      if (terminalRoot) {
        useWorkbenchSyncStore.getState().requestRunInTerminal({
          root: terminalRoot,
          title: instance.displayName,
          command: prepared.displayCommand,
        });
        setTerminalState({
          launched: true,
          command: prepared,
        });
      } else {
        setTerminalState({
          launched: false,
          command: prepared,
        });
      }
    } catch (err) {
      setError(
        extractErrorMessage(err) || t("marketplace.acpAuthTerminalFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  // Submits a zero-echo `env_var` credential into Pamu's encrypted secret store and re-probes the instance.
  const handleSaveEnvVar = async () => {
    const trimmed = secretInput.trim();
    if (!trimmed) {
      setError(t("marketplace.acpAuthEnvVarEmptyError"));
      return;
    }
    setBusy(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const updated = await onUpdateInstance(
        buildEnvVarSecretUpdateInput(instance, envVarName, trimmed),
      );
      if (!updated) {
        setError(t("marketplace.acpAuthEnvVarSaveFailed"));
        return;
      }
      setSecretInput("");
      setSuccessMessage(t("marketplace.acpAuthEnvVarSaved"));
      await onRecheck(instance.id);
    } catch (err) {
      setError(
        extractErrorMessage(err) || t("marketplace.acpAuthEnvVarSaveFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  const tagLabel =
    method.kind === "agent"
      ? t("marketplace.acpAuthMethodAgentTag")
      : method.kind === "terminal"
        ? t("marketplace.acpAuthMethodTerminalTag")
        : t("marketplace.acpAuthMethodEnvVarTag");

  return (
    <div
      data-testid={`acp-auth-method-${method.id}`}
      data-auth-kind={method.kind}
      className="flex flex-col gap-3 rounded-md border border-border-subtle bg-card p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">
              {method.name}
            </span>
            <span className="rounded-sm bg-surface px-1.5 py-0.5 text-xs text-muted-foreground">
              {tagLabel}
            </span>
          </div>
          {method.description && (
            <p className="text-xs text-muted-foreground">
              {method.description}
            </p>
          )}
        </div>

        {method.kind === "agent" && (
          <Button
            type="button"
            size="xs"
            disabled={busy}
            data-testid={`acp-auth-agent-run-${method.id}`}
            onClick={() => void handleRunAgentAuth()}
          >
            {busy ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <LogIn data-icon="inline-start" />
            )}
            <span>
              {busy
                ? t("marketplace.acpAuthRunningAgent")
                : t("marketplace.acpAuthRunAgentAction")}
            </span>
          </Button>
        )}

        {method.kind === "terminal" && (
          <Button
            type="button"
            size="xs"
            disabled={busy}
            data-testid={`acp-auth-terminal-open-${method.id}`}
            onClick={() => void handleLaunchTerminalAuth()}
          >
            {busy ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Terminal data-icon="inline-start" />
            )}
            <span>
              {busy
                ? t("marketplace.acpAuthPreparingTerminal")
                : t("marketplace.acpAuthOpenTerminalAction")}
            </span>
          </Button>
        )}
      </div>

      {method.kind === "terminal" && (
        <div className="flex flex-col gap-2">
          {terminalState && (
            <div
              data-testid={`acp-auth-terminal-state-${method.id}`}
              className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface p-2.5 text-xs text-muted-foreground"
            >
              <span>
                {terminalState.launched
                  ? t("marketplace.acpAuthTerminalLaunchedHint", {
                      command: terminalState.command.displayCommand,
                    })
                  : t("marketplace.acpAuthTerminalCopyFallback")}
              </span>
              <div className="flex items-center justify-between gap-2">
                <code className="truncate font-mono text-xs text-foreground">
                  {terminalState.command.displayCommand}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    void copy(terminalState.command.displayCommand)
                  }
                >
                  {copied ? (
                    <Check data-icon="inline-start" />
                  ) : (
                    <Copy data-icon="inline-start" />
                  )}
                  <span>
                    {copied
                      ? t("marketplace.detailActionDialogCopied")
                      : t("marketplace.detailActionDialogCopyCommand")}
                  </span>
                </Button>
              </div>
            </div>
          )}
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid={`acp-auth-terminal-refresh-${method.id}`}
              onClick={() => void onRecheck(instance.id)}
            >
              <RefreshCw data-icon="inline-start" />
              {t("marketplace.acpAuthRefreshAfterLogin")}
            </Button>
          </div>
        </div>
      )}

      {method.kind === "env_var" && (
        <div className="flex flex-col gap-2">
          <label
            htmlFor={`acp-env-${instance.id}-${method.id}`}
            className="inline-flex items-center gap-1.5 font-mono text-xs text-subtle-foreground"
          >
            <KeyRound className="size-3.5 shrink-0" />
            <span>{envVarName}</span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={`acp-env-${instance.id}-${method.id}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              data-testid={`acp-auth-env-input-${method.id}`}
              value={secretInput}
              onChange={(event) => {
                setSecretInput(event.target.value);
                if (error) setError(null);
              }}
              placeholder={t("marketplace.acpAuthEnvVarPlaceholder", {
                envVar: envVarName,
              })}
              className="h-8 min-w-52 flex-1 border-input-border bg-input font-mono text-xs text-foreground"
            />
            <Button
              type="button"
              size="xs"
              disabled={busy}
              data-testid={`acp-auth-env-save-${method.id}`}
              onClick={() => void handleSaveEnvVar()}
            >
              {busy && <Spinner data-icon="inline-start" />}
              <span>
                {busy
                  ? t("marketplace.acpAuthEnvVarSaving")
                  : t("marketplace.acpAuthEnvVarSaveAction")}
              </span>
            </Button>
          </div>
        </div>
      )}

      {successMessage && (
        <StatusAlert
          tone="success"
          density="compact"
          description={successMessage}
        />
      )}
      {error && (
        <StatusAlert tone="destructive" density="compact" description={error} />
      )}
    </div>
  );
}

// Returns whether the decoupled 3-way ACP authentication panel should be shown for an instance.
export function shouldShowAcpAuthPanel(active: ProviderInstanceState): boolean {
  return (
    active.instance.providerKind === "acp" &&
    (active.readiness.authMethods.length > 0 ||
      active.readiness.auth?.status === "unauthenticated" ||
      active.readiness.cliAvailable)
  );
}

// Decoupled ACP CLI-ready vs Auth-status panel rendering all advertised `agent`, `terminal`, and `env_var` auth methods.
export function AcpAuthMethodsPanel({
  instanceState,
  terminalRoot = null,
  onUpdateInstance,
  onRecheck,
  onAuthenticate = authenticateAcpInstance,
  onPrepareTerminalAuth = prepareAcpTerminalAuth,
}: AcpAuthMethodsPanelProps) {
  const { t } = useTranslation();
  const { instance, readiness } = instanceState;
  const authStatus = readiness.auth?.status ?? "unknown";
  const methods = readiness.authMethods;

  return (
    <section
      data-testid={`acp-auth-panel-${instance.id}`}
      data-cli-ready={readiness.cliAvailable ? "true" : "false"}
      data-auth-status={authStatus}
      className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 shrink-0 text-muted-foreground" />
          <h3 className="text-base font-semibold text-foreground">
            {t("marketplace.acpAuthTitle")}
          </h3>
        </div>

        {/* Strictly decoupled badges: CLI availability vs authentication status */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid="acp-auth-cli-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
              readiness.cliAvailable
                ? "bg-success-surface text-success-surface-foreground"
                : "bg-destructive-surface text-destructive-surface-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                readiness.cliAvailable ? "bg-success" : "bg-destructive",
              )}
            />
            <span>
              {readiness.cliAvailable
                ? t("marketplace.acpAuthCliReadyBadge")
                : t("marketplace.acpAuthCliMissingBadge")}
            </span>
          </span>

          <span
            data-testid="acp-auth-status-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
              authStatus === "authenticated"
                ? "bg-success-surface text-success-surface-foreground"
                : "bg-warning-surface text-warning-surface-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                authStatus === "authenticated" ? "bg-success" : "bg-warning",
              )}
            />
            <span>
              {authStatus === "authenticated"
                ? t("marketplace.acpAuthSignedInBadge")
                : authStatus === "unauthenticated"
                  ? t("marketplace.acpAuthUnsignedBadge")
                  : t("marketplace.acpAuthUnknownBadge")}
            </span>
          </span>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        {authStatus === "authenticated"
          ? t("marketplace.acpAuthSummaryReady")
          : t("marketplace.acpAuthSummaryUnauthenticated")}
      </p>

      {readiness.cliAvailable && methods.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          {methods.map((method) => (
            <AcpAuthMethodCard
              key={method.id}
              method={method}
              instance={instance}
              terminalRoot={terminalRoot}
              onUpdateInstance={onUpdateInstance}
              onRecheck={onRecheck}
              onAuthenticate={onAuthenticate}
              onPrepareTerminalAuth={onPrepareTerminalAuth}
            />
          ))}
        </div>
      ) : (
        readiness.cliAvailable &&
        authStatus !== "authenticated" && (
          <p className="text-xs text-subtle-foreground">
            {t("marketplace.acpAuthNoMethodsHint")}
          </p>
        )
      )}
    </section>
  );
}
