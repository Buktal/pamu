/**
 * Registers the enclosing floating overlay popup element so native child WebViews
 * yield only when geometrically overlapped by an open popover, menu, or select popup.
 */
import { useCallback, useId, useRef } from "react";
import { useFloatingOverlayScope } from "@/state";

// Registers the parent element of this marker node with `useDialogStore.activeFloatingOverlays`.
export function FloatingOverlayScope({
  prefix = "overlay-floating",
}: {
  prefix?: string;
}) {
  const overlayScopeId = useId();
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const resolveElement = useCallback(
    () => markerRef.current?.parentElement ?? null,
    [],
  );
  useFloatingOverlayScope(`${prefix}:${overlayScopeId}`, true, resolveElement);
  return <span ref={markerRef} aria-hidden="true" hidden />;
}
