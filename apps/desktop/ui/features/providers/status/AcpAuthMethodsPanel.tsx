/**
 * Standard ACP sign-in methods (`agent` / `terminal` / `env_var`) shown inline in the login row of
 * ACP instances (official registry agents and custom local agents) while they are not signed in.
 * Handles native ACP `authenticate(methodId)`, Pamu integrated terminal handoff, and zero-echo
 * `env_var` secret submission stored strictly in Pamu's encrypted secrets store.
 */
import type {
  AcpAuthenticateResult,
  AcpAuthMethodInfo,
  AcpTerminalAuthCommand,
  ProviderEnvVarPatch,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { LogIn, RefreshCw, Terminal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  authenticateAcpInstance,
  prepareAcpTerminalAuth,
} from "@/agent/marketplace";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { Input } from "@/components/ui/input";
import { extractErrorMessage } from "@/i18n";
import { type TerminalExecutionRootRef, useWorkbenchSyncStore } from "@/state";
import { ProviderCommandLine } from "./ProviderCommandLine";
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

type AcpMethodRunner = (
  run: () => Promise<string | null>,
  fallbackErrorKey:
    | "marketplace.acpAuthAgentFailed"
    | "marketplace.acpAuthTerminalFailed"
    | "marketplace.acpAuthEnvVarSaveFailed",
) => Promise<void>;

// Renders the zero-echo env_var credential input with its save action.
function AcpEnvVarInput({
  inputId,
  envVarName,
  methodId,
  busy,
  onSave,
}: {
  inputId: string;
  envVarName: string;
  methodId: string;
  busy: boolean;
  onSave: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        id={inputId}
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={envVarName}
        data-testid={`acp-auth-env-input-${methodId}`}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={t("marketplace.acpAuthEnvVarPlaceholder", {
          envVar: envVarName,
        })}
        className="h-7 min-w-52 flex-1 border-input-border bg-input font-mono text-sm text-foreground"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy || value.trim().length === 0}
        data-testid={`acp-auth-env-save-${methodId}`}
        onClick={() => {
          onSave(value.trim());
          setValue("");
        }}
      >
        {busy && <AppSpinner data-icon="inline-start" />}
        {t("marketplace.acpAuthEnvVarSaveAction")}
      </Button>
    </div>
  );
}

// Renders one compact ACP sign-in method row (`agent`, `terminal`, or `env_var`).
function AcpAuthMethodRow({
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
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    error: boolean;
  } | null>(null);
  const [terminalCommand, setTerminalCommand] = useState<string | null>(null);
  const envVarName = method.envVarName ?? method.id;

  // Runs one sign-in action with shared busy state and a single error/success outlet.
  const runAction: AcpMethodRunner = async (run, fallbackErrorKey) => {
    setBusy(true);
    setMessage(null);
    try {
      const success = await run();
      if (success) setMessage({ text: success, error: false });
    } catch (err) {
      setMessage({
        text: extractErrorMessage(err) || t(fallbackErrorKey),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  // Triggers native ACP `authenticate(methodId)` and refreshes instance probe status.
  const handleAgentAuth = () =>
    runAction(async () => {
      await runAgentAuthFlow({
        instanceId: instance.id,
        methodId: method.id,
        authenticate: onAuthenticate,
        recheck: onRecheck,
      });
      return t("marketplace.acpAuthAgentSuccess");
    }, "marketplace.acpAuthAgentFailed");

  // Prepares the controlled login command and launches it in the integrated terminal when a workspace is bound.
  const handleTerminalAuth = () =>
    runAction(async () => {
      const prepared = await onPrepareTerminalAuth({
        instanceId: instance.id,
        methodId: method.id,
      });
      setTerminalCommand(prepared.displayCommand);
      if (!terminalRoot) return t("marketplace.acpAuthTerminalCopyFallback");
      useWorkbenchSyncStore.getState().requestRunInTerminal({
        root: terminalRoot,
        title: instance.displayName,
        command: prepared.displayCommand,
      });
      return t("marketplace.acpAuthTerminalLaunchedHint");
    }, "marketplace.acpAuthTerminalFailed");

  // Stores a zero-echo `env_var` credential in Pamu's encrypted secret store and re-probes the instance.
  const handleSaveEnvVar = (value: string) =>
    runAction(async () => {
      const updated = await onUpdateInstance(
        buildEnvVarSecretUpdateInput(instance, envVarName, value),
      );
      if (!updated) throw new Error(t("marketplace.acpAuthEnvVarSaveFailed"));
      await onRecheck(instance.id);
      return t("marketplace.acpAuthEnvVarSaved");
    }, "marketplace.acpAuthEnvVarSaveFailed");

  return (
    <div
      data-testid={`acp-auth-method-${method.id}`}
      data-auth-kind={method.kind}
      className="flex flex-col gap-1.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="text-sm font-medium text-foreground">
            {method.name}
          </span>
          {method.description && (
            <span className="text-sm text-muted-foreground">
              {method.description}
            </span>
          )}
        </div>
        {method.kind === "agent" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            data-testid={`acp-auth-agent-run-${method.id}`}
            onClick={() => void handleAgentAuth()}
          >
            {busy ? (
              <AppSpinner data-icon="inline-start" />
            ) : (
              <LogIn data-icon="inline-start" />
            )}
            {t("marketplace.acpAuthRunAgentAction")}
          </Button>
        )}
        {method.kind === "terminal" && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid={`acp-auth-terminal-open-${method.id}`}
              onClick={() => void handleTerminalAuth()}
            >
              {busy ? (
                <AppSpinner data-icon="inline-start" />
              ) : (
                <Terminal data-icon="inline-start" />
              )}
              {t("marketplace.acpAuthOpenTerminalAction")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("marketplace.acpAuthRefreshAfterLogin")}
              data-testid={`acp-auth-terminal-refresh-${method.id}`}
              onClick={() => void onRecheck(instance.id)}
            >
              <RefreshCw />
            </Button>
          </div>
        )}
      </div>

      {method.kind === "env_var" && (
        <AcpEnvVarInput
          inputId={`acp-env-${instance.id}-${method.id}`}
          envVarName={envVarName}
          methodId={method.id}
          busy={busy}
          onSave={(value) => void handleSaveEnvVar(value)}
        />
      )}
      {terminalCommand && (
        <ProviderCommandLine
          command={terminalCommand}
          testIdPrefix={`acp-auth-terminal-${method.id}`}
        />
      )}
      {message && (
        <p
          className={
            message.error
              ? "text-sm text-destructive-surface-foreground"
              : "text-sm text-muted-foreground"
          }
        >
          {message.text}
        </p>
      )}
    </div>
  );
}

// Returns whether ACP sign-in methods should be offered for this launchable, unsigned ACP agent.
export function shouldShowAcpAuthPanel(active: ProviderInstanceState): boolean {
  return (
    active.instance.providerKind === "acp" &&
    active.readiness.cliAvailable &&
    active.readiness.auth?.status !== "authenticated" &&
    (active.readiness.authMethods.length > 0 ||
      active.readiness.auth?.status === "unauthenticated")
  );
}

// Lists every advertised ACP sign-in method, or a one-line hint when the agent advertises none.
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
  const methods = readiness.authMethods;

  return (
    <div
      data-testid={`acp-auth-panel-${instance.id}`}
      data-cli-ready={readiness.cliAvailable ? "true" : "false"}
      data-auth-status={readiness.auth?.status ?? "unknown"}
      className="flex flex-col gap-3"
    >
      {methods.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("marketplace.acpAuthNoMethodsHint")}
        </p>
      ) : (
        methods.map((method) => (
          <AcpAuthMethodRow
            key={method.id}
            method={method}
            instance={instance}
            terminalRoot={terminalRoot}
            onUpdateInstance={onUpdateInstance}
            onRecheck={onRecheck}
            onAuthenticate={onAuthenticate}
            onPrepareTerminalAuth={onPrepareTerminalAuth}
          />
        ))
      )}
    </div>
  );
}
