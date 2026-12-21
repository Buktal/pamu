/**
 * Pure state machine for direct offline Diagnostic Bundle export.
 * Tracks idle, exporting, saved, cancelled, and controlled error states without any preview cache.
 */
import type { DiagnosticBundleExportResult } from "@pamu/contracts";
import { extractErrorMessage } from "@/i18n";

/** Export completion phase displayed inside the diagnostic bundle dialog. */
export type DiagnosticBundleExportPhase =
  | { kind: "idle" }
  | { kind: "exporting" }
  | { kind: "saved"; result: DiagnosticBundleExportResult }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

/** Immutable view state owned by the diagnostic bundle controller. */
export interface DiagnosticBundleDialogState {
  exportPhase: DiagnosticBundleExportPhase;
}

/** Injectable host operation for the diagnostic bundle controller. */
export interface DiagnosticBundleControllerDeps {
  exportBundle: () => Promise<DiagnosticBundleExportResult>;
}

// Returns the initial idle state before an export is triggered.
export function createInitialDiagnosticBundleState(): DiagnosticBundleDialogState {
  return { exportPhase: { kind: "idle" } };
}

// Creates a stateful controller coordinating direct offline `.zip` export, cancellation, and error feedback.
export function createDiagnosticBundleController(
  deps: DiagnosticBundleControllerDeps,
  onChange?: (state: DiagnosticBundleDialogState) => void,
) {
  let state = createInitialDiagnosticBundleState();
  let generation = 0;

  const update = (next: DiagnosticBundleDialogState) => {
    state = next;
    onChange?.(state);
  };

  return {
    // Returns the latest immutable dialog state snapshot.
    getState: (): DiagnosticBundleDialogState => state,

    // Resets export feedback when the dialog closes and invalidates any in-flight export completion.
    reset: () => {
      generation += 1;
      update(createInitialDiagnosticBundleState());
    },

    // Triggers the native Save dialog, streams the redacted `.zip` offline, and records outcome.
    confirmExport: async (): Promise<DiagnosticBundleExportResult | null> => {
      if (state.exportPhase.kind === "exporting") {
        return null;
      }
      const runGeneration = generation;
      update({ exportPhase: { kind: "exporting" } });
      try {
        const result = await deps.exportBundle();
        if (runGeneration !== generation) return null;
        update({
          exportPhase: result.saved
            ? { kind: "saved", result }
            : { kind: "cancelled" },
        });
        return result;
      } catch (error) {
        if (runGeneration !== generation) return null;
        update({
          exportPhase: {
            kind: "error",
            message: extractErrorMessage(error) ?? "",
          },
        });
        return null;
      }
    },
  };
}
