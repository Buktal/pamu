/**
 * Capture-phase window keydown recorder hook for interactive shortcut remapping in Settings -> Shortcuts.
 * Isolates recording state, IME/Escape guards, conflict detection, and inline validation feedback.
 */

import type { HostPlatform, ShortcutBindingOverride } from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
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

type ShortcutRecordAnnouncementKind = "recording" | "cancelled" | "saved";

export interface ShortcutRecordAnnouncement {
  kind: ShortcutRecordAnnouncementKind;
  id: ShortcutId;
  seq: number;
}

export interface ShortcutRecorderState {
  recordingId: ShortcutId | null;
  feedback: { id: ShortcutId; detail: ShortcutRecordFeedback } | null;
  announcement: ShortcutRecordAnnouncement | null;
  startRecording: (id: ShortcutId) => void;
  cancelRecording: () => void;
  clearFeedback: () => void;
}

// Returns whether a captured shortcut matches the platform default binding for `id`.
function isDefaultShortcutBinding(
  id: ShortcutId,
  binding: ShortcutBindingOverride,
  platform: HostPlatform,
): boolean {
  const base = resolveShortcutSpec(getShortcutSpec(id), undefined, platform);
  return (
    binding.key === base.key &&
    binding.requiresMod === base.requiresMod &&
    Boolean(binding.requiresAlt) === Boolean(base.requiresAlt) &&
    Boolean(binding.requiresShift) === Boolean(base.requiresShift)
  );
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
  const [announcement, setAnnouncement] =
    useState<ShortcutRecordAnnouncement | null>(null);
  const announcementSeqRef = useRef(0);

  const announce = useCallback(
    (kind: ShortcutRecordAnnouncementKind, id: ShortcutId) => {
      announcementSeqRef.current += 1;
      setAnnouncement({ kind, id, seq: announcementSeqRef.current });
    },
    [],
  );

  const startRecording = useCallback(
    (id: ShortcutId) => {
      setFeedback(null);
      if (recordingId === id) {
        setRecordingId(null);
        announce("cancelled", id);
        return;
      }
      setRecordingId(id);
      announce("recording", id);
    },
    [announce, recordingId],
  );

  const cancelRecording = useCallback(() => {
    if (recordingId) {
      announce("cancelled", recordingId);
    }
    setRecordingId(null);
  }, [announce, recordingId]);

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
      if (result.status === "cancel") {
        if (!result.preserveDefault) {
          event.preventDefault();
          event.stopPropagation();
        }
        setRecordingId(null);
        setFeedback(null);
        announce("cancelled", recordingId);
        return;
      }
      event.preventDefault();
      event.stopPropagation();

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

      setRecordingId(null);
      setFeedback(null);
      announce("saved", recordingId);
      if (!isDefaultShortcutBinding(recordingId, result.binding, platform)) {
        onCommit(recordingId, result.binding);
      } else if (overrides[recordingId]) {
        onCommit(recordingId, null);
      }
    };

    const handleWindowBlur = () => {
      setRecordingId(null);
      announce("cancelled", recordingId);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [announce, onCommit, overrides, platform, recordingId]);

  return {
    recordingId,
    feedback,
    announcement,
    startRecording,
    cancelRecording,
    clearFeedback,
  };
}
