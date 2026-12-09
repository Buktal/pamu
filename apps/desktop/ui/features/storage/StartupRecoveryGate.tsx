/**
 * Boot-time gate checking `shell_get_startup_recovery_state` before mounting the normal workbench.
 * Prevents any `AgentRuntime` IPC queries when the host entered Startup Recovery Mode, and disarms
 * the 20-second startup readiness watchdog once the recovery UI mounts.
 */
import type { StartupRecoveryState } from "@pamu/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { getStartupRecoveryState } from "@/agent/shell";
import { notifyMainWindowReady } from "@/agent/startup";
import { StartupRecoveryView } from "./StartupRecoveryView";

export interface StartupRecoveryGateProps {
  children: ReactNode;
  recoveryExtraSlot?: ReactNode;
}

// Gates root rendering between Startup Recovery Mode and the normal desktop workspace shell.
export function StartupRecoveryGate({
  children,
  recoveryExtraSlot,
}: StartupRecoveryGateProps) {
  const [phase, setPhase] = useState<
    | { kind: "checking" }
    | { kind: "normal" }
    | { kind: "recovery"; state: StartupRecoveryState }
  >({ kind: "checking" });

  useEffect(() => {
    let active = true;
    void getStartupRecoveryState()
      .then((recovery) => {
        if (!active) return;
        if (recovery) {
          setPhase({ kind: "recovery", state: recovery });
          notifyMainWindowReady();
        } else {
          setPhase({ kind: "normal" });
        }
      })
      .catch(() => {
        if (active) {
          setPhase({ kind: "normal" });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  if (phase.kind === "checking") {
    return <div className="h-screen w-screen bg-sidebar" />;
  }
  if (phase.kind === "recovery") {
    return (
      <>
        <StartupRecoveryView initialState={phase.state} />
        {recoveryExtraSlot}
      </>
    );
  }
  return <>{children}</>;
}
