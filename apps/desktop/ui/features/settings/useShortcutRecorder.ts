/**
 * Capture-phase window keydown recorder hook for interactive shortcut remapping in Settings -> Shortcuts.
 * Isolates recording state, IME/Escape guards, conflict detection, and inline validation feedback.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { useCallback, useEffect, useState } from "react";
import { setShortcutRecording } from "@/agent/shell";
import {
  captureShortcutFromKeyboardEvent,
  findShortcutConflict,
  getShortcutSpec,
  resolveShortcutSpec,
  type ShortcutId,
  type ShortcutOverridesMap,
} from "@/lib/shortcuts";

export type ShortcutRecordFeedback =
  | { kind: "missing-modifier" }
  | { kind: "reserved" }
  | { kind: "conflict"; conflictId: ShortcutId };

export interface ShortcutRecorderState {
  recordingId: ShortcutId | null;
  feedback: { id: ShortcutId; detail: ShortcutRecordFeedback } | null;
  startRecording: (id: ShortcutId) => void;
  cancelRecording: () => void;
  clearFeedback: () => void;
}

// Manages inline click-to-record capture on window keydown (capture phase) with conflict and OS-chord guards.
export function useShortcutRecorder(params: {
  platform: HostPlatform;
  overrides: ShortcutOverridesMap;
  onCommit: (id: ShortcutId, binding: ShortcutBindingOverride | null) => void;
}): ShortcutRecorderState {
  const { platform, overrides, onCommit } = params;
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
  const [feedback, setFeedback] = useState<{
    id: ShortcutId;
    detail: ShortcutRecordFeedback;
  } | null>(null);

  const startRecording = useCallback((id: ShortcutId) => {
    setFeedback(null);
    setRecordingId((current) => (current === id ? null : id));
  }, []);

  const cancelRecording = useCallback(() => {
    setRecordingId(null);
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  const isRecording = recordingId !== null;
  useEffect(() => {
    if (!isRecording || platform !== "macos") return;
    void setShortcutRecording(true).catch(() => {});
    return () => {
      void setShortcutRecording(false).catch(() => {});
    };
  }, [isRecording, platform]);

  useEffect(() => {
    if (!recordingId || typeof window === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const result = captureShortcutFromKeyboardEvent(
        event,
        platform,
        recordingId,
      );
      if (result.status === "ignore") return;
      event.preventDefault();
      event.stopPropagation();

      if (result.status === "cancel") {
        setRecordingId(null);
        setFeedback(null);
        return;
      }
      if (result.status === "error") {
        setFeedback({ id: recordingId, detail: { kind: result.reason } });
        return;
      }

      const conflictId = findShortcutConflict(
        recordingId,
        result.binding,
        platform,
        overrides,
      );
      if (conflictId) {
        setFeedback({
          id: recordingId,
          detail: { kind: "conflict", conflictId },
        });
        return;
      }

      const base = resolveShortcutSpec(
        getShortcutSpec(recordingId),
        undefined,
        platform,
      );
      const isDefault =
        result.binding.key === base.key &&
        result.binding.requiresMod === base.requiresMod &&
        Boolean(result.binding.requiresAlt) === Boolean(base.requiresAlt) &&
        Boolean(result.binding.requiresShift) === Boolean(base.requiresShift);
      setRecordingId(null);
      setFeedback(null);
      if (!isDefault) {
        onCommit(recordingId, result.binding);
      } else if (overrides[recordingId]) {
        onCommit(recordingId, null);
      }
    };

    const handleWindowBlur = () => {
      setRecordingId(null);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [onCommit, overrides, platform, recordingId]);

  return {
    recordingId,
    feedback,
    startRecording,
    cancelRecording,
    clearFeedback,
  };
}
