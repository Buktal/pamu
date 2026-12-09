/**
 * Pure state machine and formatting helpers for the pre-export Diagnostic Bundle preview dialog.
 * Decouples preview loading, tab selection, save confirmation, cancellation, and error feedback from DOM wiring.
 */
import type {
  DiagnosticBundleExportResult,
  DiagnosticBundlePreview,
  DiagnosticBundleTimeRange,
} from "@pamu/contracts";
import { extractErrorMessage } from "@/i18n";

/** Export completion phase displayed inside the diagnostic bundle dialog footer/banner. */
export type DiagnosticBundleExportPhase =
  | { kind: "idle" }
  | { kind: "exporting" }
  | { kind: "saved"; result: DiagnosticBundleExportResult }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

/** Immutable view state owned by the diagnostic bundle preview controller. */
export interface DiagnosticBundleDialogState {
  loading: boolean;
  preview: DiagnosticBundlePreview | null;
  loadError: string | null;
  activeExcerptPath: string | null;
  exportPhase: DiagnosticBundleExportPhase;
}

/** Injectable host operations for the diagnostic bundle controller. */
export interface DiagnosticBundleControllerDeps {
  loadPreview: () => Promise<DiagnosticBundlePreview>;
  exportBundle: () => Promise<DiagnosticBundleExportResult>;
}

// Returns the initial idle state before the dialog opens and loads a preview.
export function createInitialDiagnosticBundleState(): DiagnosticBundleDialogState {
  return {
    loading: false,
    preview: null,
    loadError: null,
    activeExcerptPath: null,
    exportPhase: { kind: "idle" },
  };
}

// Computes total redaction replacements across secrets, paths, and sensitive structured fields.
export function countTotalRedactions(preview: DiagnosticBundlePreview): number {
  const { redactionSummary } = preview;
  return (
    redactionSummary.secretReplacements +
    redactionSummary.homePathReplacements +
    redactionSummary.workspacePathReplacements +
    redactionSummary.sensitiveFieldReplacements
  );
}

// Formats an optional millisecond Unix timestamp range as compact locale-neutral UTC/local strings.
export function formatDiagnosticTimeRange(
  range: DiagnosticBundleTimeRange | null,
  locale: string,
): string | null {
  if (!range) return null;
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const start = formatter.format(new Date(range.startMs));
  const end = formatter.format(new Date(range.endMs));
  return start === end ? start : `${start} – ${end}`;
}

// Picks a valid active excerpt path after loading a new preview, defaulting to the first available tab.
export function resolveActiveExcerptPath(
  preview: DiagnosticBundlePreview,
  currentPath: string | null,
): string | null {
  if (
    currentPath &&
    preview.excerpts.some((excerpt) => excerpt.path === currentPath)
  ) {
    return currentPath;
  }
  return preview.excerpts[0]?.path ?? null;
}

// Creates a stateful controller coordinating preview load, excerpt switching, and offline `.zip` save confirmation.
export function createDiagnosticBundleController(
  deps: DiagnosticBundleControllerDeps,
  onChange?: (state: DiagnosticBundleDialogState) => void,
) {
  let state = createInitialDiagnosticBundleState();
  let loadSeq = 0;

  // Commits a partial state update and notifies subscribers.
  const update = (next: DiagnosticBundleDialogState) => {
    state = next;
    onChange?.(state);
  };

  return {
    // Returns the latest immutable dialog state snapshot.
    getState: (): DiagnosticBundleDialogState => state,

    // Resets state when the dialog closes.
    reset: () => {
      loadSeq += 1;
      update(createInitialDiagnosticBundleState());
    },

    // Loads or refreshes the redacted diagnostic bundle preview from the host.
    loadPreview: async (): Promise<DiagnosticBundlePreview | null> => {
      const seq = ++loadSeq;
      update({
        ...state,
        loading: true,
        loadError: null,
        exportPhase: { kind: "idle" },
      });
      try {
        const preview = await deps.loadPreview();
        if (seq !== loadSeq) return null;
        update({
          loading: false,
          preview,
          loadError: null,
          activeExcerptPath: resolveActiveExcerptPath(
            preview,
            state.activeExcerptPath,
          ),
          exportPhase: { kind: "idle" },
        });
        return preview;
      } catch (error) {
        if (seq !== loadSeq) return null;
        update({
          loading: false,
          preview: null,
          loadError: extractErrorMessage(error),
          activeExcerptPath: null,
          exportPhase: { kind: "idle" },
        });
        return null;
      }
    },

    // Selects which redacted archive file excerpt is shown in the preview pane.
    selectExcerpt: (path: string) => {
      if (!state.preview?.excerpts.some((item) => item.path === path)) return;
      update({ ...state, activeExcerptPath: path });
    },

    // Triggers the host native Save dialog and records saved, cancelled, or error status.
    confirmExport: async (): Promise<DiagnosticBundleExportResult | null> => {
      if (
        state.loading ||
        !state.preview ||
        state.exportPhase.kind === "exporting"
      ) {
        return null;
      }
      update({ ...state, exportPhase: { kind: "exporting" } });
      try {
        const result = await deps.exportBundle();
        if (result.saved) {
          update({ ...state, exportPhase: { kind: "saved", result } });
        } else {
          update({ ...state, exportPhase: { kind: "cancelled" } });
        }
        return result;
      } catch (error) {
        update({
          ...state,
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
