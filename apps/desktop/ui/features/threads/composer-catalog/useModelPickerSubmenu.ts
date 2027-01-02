/**
 * Manages the hover-corridor open state, horizontal placement, and Escape-key dismissal
 * for the cascading provider-instance submenu attached to `ModelPickerContent`.
 */

import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { isImeComposing } from "@/lib/shortcuts";
import type { ProviderInstanceSwitchControl } from "./ModelPickerSections";

// Checks whether a pointer coordinate stays inside the submenu trigger, panel, or connecting hover corridor.
function isPointInSubmenuCorridor(
  x: number,
  y: number,
  triggerRect: DOMRect,
  submenuRect: DOMRect,
  submenuSide: "left" | "right",
): boolean {
  const isPointInRect = (rect: DOMRect, pad = 4): boolean =>
    x >= rect.left - pad &&
    x <= rect.right + pad &&
    y >= rect.top - pad &&
    y <= rect.bottom + pad;
  if (isPointInRect(triggerRect) || isPointInRect(submenuRect)) {
    return true;
  }
  const corridorLeft = Math.min(triggerRect.right, submenuRect.left) - 4;
  const corridorRight = Math.max(triggerRect.left, submenuRect.right) + 4;
  const corridorTop = Math.min(triggerRect.top, submenuRect.top) - 6;
  const corridorBottom = Math.max(triggerRect.bottom, submenuRect.bottom) + 6;
  const inHorizontalBridge =
    submenuSide === "right"
      ? x >= triggerRect.left && x <= submenuRect.right
      : x >= submenuRect.left && x <= triggerRect.right;
  return (
    inHorizontalBridge &&
    x >= corridorLeft &&
    x <= corridorRight &&
    y >= corridorTop &&
    y <= corridorBottom
  );
}

// Tracks cascading provider submenu placement, hover-corridor dismissal, and Escape-key focus return.
export function useModelPickerSubmenu(
  providerSwitcher: ProviderInstanceSwitchControl | undefined,
) {
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuSide, setSubmenuSide] = useState<"left" | "right">("right");
  const contentRootRef = useRef<HTMLDivElement | null>(null);
  const providerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!submenuOpen || typeof window === "undefined") return;
    const handlePointerMove = (event: PointerEvent) => {
      const triggerRect = providerTriggerRef.current?.getBoundingClientRect();
      const submenuRect = submenuRef.current?.getBoundingClientRect();
      if (!triggerRect || !submenuRect) return;
      if (
        !isPointInSubmenuCorridor(
          event.clientX,
          event.clientY,
          triggerRect,
          submenuRect,
          submenuSide,
        )
      ) {
        setSubmenuOpen(false);
      }
    };
    window.addEventListener("pointermove", handlePointerMove, {
      passive: true,
    });
    return () => window.removeEventListener("pointermove", handlePointerMove);
  }, [submenuOpen, submenuSide]);

  const handleContentKeyDownCapture = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (
        !submenuOpen ||
        event.key !== "Escape" ||
        isImeComposing(event.nativeEvent)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setSubmenuOpen(false);
      providerTriggerRef.current?.focus();
    },
    [submenuOpen],
  );

  const handleHeaderHoverOpenSubmenu = useCallback(() => {
    if (
      !providerSwitcher ||
      providerSwitcher.disabled ||
      providerSwitcher.options.length === 0 ||
      typeof window === "undefined"
    ) {
      return;
    }
    const rect = contentRootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const submenuWidth = 264;
    if (window.innerWidth - rect.right >= submenuWidth + 12) {
      setSubmenuSide("right");
      setSubmenuOpen(true);
    } else if (rect.left >= submenuWidth + 12) {
      setSubmenuSide("left");
      setSubmenuOpen(true);
    }
  }, [providerSwitcher]);

  return {
    submenuOpen,
    setSubmenuOpen,
    submenuSide,
    contentRootRef,
    providerTriggerRef,
    submenuRef,
    handleContentKeyDownCapture,
    handleHeaderHoverOpenSubmenu,
  };
}
