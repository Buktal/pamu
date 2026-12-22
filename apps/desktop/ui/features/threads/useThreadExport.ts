/**
 * Reusable single-thread export action hook offering Markdown (`.md`) and JSON (`.json`) formats.
 * Used across the thread title bar, archived banner, sidebar, and archive management rows.
 */

import type {
  Thread,
  ThreadExportFormat,
  ThreadExportResult,
} from "@pamu/contracts";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { exportThread } from "@/agent/client";
import { appToast } from "@/state";

// Dispatches single-thread Markdown/JSON export via host Save dialog and surfaces controlled feedback.
export function useThreadExport() {
  const { t } = useTranslation();
  const [exportingThreadId, setExportingThreadId] = useState<string | null>(
    null,
  );

  const runExport = useCallback(
    async (
      thread: Thread,
      format: ThreadExportFormat,
    ): Promise<ThreadExportResult | null> => {
      if (exportingThreadId !== null) return null;
      setExportingThreadId(thread.id);
      try {
        const result = await exportThread({ threadId: thread.id, format });
        if (result.saved) {
          const formatLabel = format === "markdown" ? "Markdown" : "JSON";
          appToast.success(
            t("export.savedSuccess", {
              format: formatLabel,
              turns: result.turnCount,
            }),
          );
        }
        return result;
      } catch (error) {
        appToast.errorFromUnknown(error, "errors.exportThreadFailed");
        return null;
      } finally {
        setExportingThreadId(null);
      }
    },
    [exportingThreadId, t],
  );

  return {
    exportingThreadId,
    isExporting: exportingThreadId !== null,
    runExport,
  };
}
