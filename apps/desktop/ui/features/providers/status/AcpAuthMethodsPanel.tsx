/**
 * Standard ACP sign-in methods (`agent` / `terminal` / `env_var`) rendered as direct 2-column
 * horizontal rows inside Card 1 ("Status & connection") for launchable, unsigned ACP instances.
 * Handles native ACP `authenticate(methodId)`, copy-only terminal sign-in command disclosure,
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
import { Eye, EyeOff, LogIn, Terminal } from "lucide-react";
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
import { ProviderCommandLine } from "./ProviderCommandLine";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface AcpAuthMethodsPanelProps {
  instanceState: ProviderInstanceState;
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

// Renders the zero-echo env_var credential input and save button aligned to 320px.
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
  const [visible, setVisible] = useState(false);
  return (
    <div className="flex w-full items-center gap-2 sm:w-80">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Input
          id={inputId}
          type={visible ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          aria-label={envVarName}
          data-testid={`acp-auth-env-input-${methodId}`}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t("marketplace.acpAuthEnvVarPlaceholder", {
            envVar: envVarName,
          })}
          className="h-8 w-full border-input-border bg-input pr-8 font-mono text-sm text-foreground"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={
            visible
              ? t("provider.secretHideValue")
              : t("provider.secretShowValue")
          }
          onClick={() => setVisible((prev) => !prev)}
          className="absolute right-1 text-subtle-foreground hover:text-foreground"
        >
          {visible ? (
            <EyeOff className="size-3.5" />
          ) : (
            <Eye className="size-3.5" />
          )}
        </Button>
      </div>
      <Button
        type="button"
        variant="outline"
        size="lg"
        disabled={busy || value.trim().length === 0}
        data-testid={`acp-auth-env-save-${methodId}`}
        onClick={() => {
          onSave(value.trim());
          setValue("");
        }}
        className="shrink-0"
      >
        {busy && <AppSpinner data-icon="inline-start" />}
        {t("marketplace.acpAuthEnvVarSaveAction")}
      </Button>
    </div>
  );
}

// Renders one 2-column horizontal ACP sign-in row aligned to the SettingsCard 16px rails.
function AcpAuthMethodRow({
  method,
  instance,
  onUpdateInstance,
  onRecheck,
  onAuthenticate,
  onPrepareTerminalAuth,
}: {
  method: AcpAuthMethodInfo;
  instance: ProviderInstanceConfig;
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

  // Resolves the controlled sign-in command for one-click copying without spawning a hidden PTY.
  const handleTerminalAuth = () =>
    runAction(async () => {
      const prepared = await onPrepareTerminalAuth({
        instanceId: instance.id,
        methodId: method.id,
      });
      setTerminalCommand(prepared.displayCommand);
      return t("marketplace.acpAuthTerminalCopyFallback");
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

  const control =
    method.kind === "agent" ? (
      <Button
        type="button"
        variant="outline"
        size="lg"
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
    ) : method.kind === "terminal" ? (
      <Button
        type="button"
        variant="outline"
        size="lg"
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
    ) : (
      <AcpEnvVarInput
        inputId={`acp-env-${instance.id}-${method.id}`}
        envVarName={envVarName}
        methodId={method.id}
        busy={busy}
        onSave={(value) => void handleSaveEnvVar(value)}
      />
    );

  return (
    <div
      data-testid={`acp-auth-method-${method.id}`}
      data-auth-kind={method.kind}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
        <span className="text-base font-medium text-foreground">
          {method.name}
        </span>
        {method.description ? (
          <span className="text-sm text-subtle-foreground">
            {method.description}
          </span>
        ) : method.kind === "env_var" ? (
          <span className="font-mono text-sm text-subtle-foreground">
            {envVarName}
          </span>
        ) : null}
        {message && (
          <p
            className={
              message.error
                ? "text-sm text-destructive-surface-foreground"
                : "text-sm text-subtle-foreground"
            }
          >
            {message.text}
          </p>
        )}
        {terminalCommand && (
          <div className="pt-0.5">
            <ProviderCommandLine
              command={terminalCommand}
              testIdPrefix={`acp-auth-terminal-${method.id}`}
            />
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2">
        {control}
      </div>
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

// Lists every advertised ACP sign-in method as direct card rows, or a one-line hint when none exist.
export function AcpAuthMethodsPanel({
  instanceState,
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
      className="divide-y divide-border"
    >
      {methods.length === 0 ? (
        <p className="px-4 py-3 text-sm text-subtle-foreground">
          {t("marketplace.acpAuthNoMethodsHint")}
        </p>
      ) : (
        methods.map((method) => (
          <AcpAuthMethodRow
            key={method.id}
            method={method}
            instance={instance}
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
