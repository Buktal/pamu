/**
 * Platform-aware shell frame geometry helpers and resizable animated left sidebar frame.
 * Supports smooth 200ms open/close transitions, zero-reflow pointer drag resizing (264px to 50%
 * viewport width), keyboard 16px stepping with Home/End bounds, and 300ms debounced narrow-window
 * auto-collapse.
 */

import type { HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import { debounce } from "es-toolkit";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  clampSidebarWidth,
  MIN_SIDEBAR_WIDTH,
  type PlatformShellChrome,
  resolveMaxSidebarWidth,
  resolvePlatformShellChrome,
  SIDEBAR_KEYBOARD_STEP,
  useLayoutStore,
} from "@/state";

export { type PlatformShellChrome, resolvePlatformShellChrome };

// Subscribes to window resizes with a 300ms idle debounce to auto-collapse right side pane then left sidebar.
export function useNarrowViewportAutoCollapse(): void {
  const applyNarrowViewportCollapse = useLayoutStore(
    (state) => state.applyNarrowViewportCollapse,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const schedule = debounce(() => {
      applyNarrowViewportCollapse(window.innerWidth);
    }, 300);
    window.addEventListener("resize", schedule);
    return () => {
      schedule.cancel();
      window.removeEventListener("resize", schedule);
    };
  }, [applyNarrowViewportCollapse]);
}

export interface ResizableSidebarFrameProps {
  open: boolean;
  resizable: boolean;
  platform: HostPlatform;
  children: ReactNode;
}

// Wraps the workspace or settings sidebar with 200ms open/close animation and direct-DOM drag resize.
export function ResizableSidebarFrame({
  open,
  resizable,
  platform,
  children,
}: ResizableSidebarFrameProps) {
  const { t } = useTranslation();
  const sidebarWidth = useLayoutStore((state) => state.sidebarWidth);
  const setSidebarWidth = useLayoutStore((state) => state.setSidebarWidth);
  const stepSidebarWidth = useLayoutStore((state) => state.stepSidebarWidth);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = (event: React.PointerEvent<HTMLHRElement>) => {
    if (!resizable || !open) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = containerRef.current?.offsetWidth ?? sidebarWidth;
    let latestWidth = startWidth;
    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = clampSidebarWidth(
        startWidth + (moveEvent.clientX - startX),
        window.innerWidth,
      );
      if (containerRef.current) {
        containerRef.current.style.width = `${latestWidth}px`;
      }
      if (innerRef.current) {
        innerRef.current.style.minWidth = `${latestWidth}px`;
        innerRef.current.style.width = `${latestWidth}px`;
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragging(false);
      setSidebarWidth(latestWidth, window.innerWidth);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLHRElement>) => {
    if (!resizable || !open) return;
    const viewport =
      typeof window !== "undefined" ? window.innerWidth : undefined;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepSidebarWidth(-SIDEBAR_KEYBOARD_STEP, viewport);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepSidebarWidth(SIDEBAR_KEYBOARD_STEP, viewport);
    } else if (event.key === "Home") {
      event.preventDefault();
      setSidebarWidth(MIN_SIDEBAR_WIDTH, viewport);
    } else if (event.key === "End") {
      event.preventDefault();
      setSidebarWidth(resolveMaxSidebarWidth(viewport), viewport);
    }
  };

  const effectiveWidth = resizable
    ? open
      ? `${sidebarWidth}px`
      : "0px"
    : undefined;
  const maxNow =
    typeof window !== "undefined"
      ? resolveMaxSidebarWidth(window.innerWidth)
      : 600;

  return (
    <TooltipProvider delay={300}>
      <div
        ref={containerRef}
        data-testid="shell-sidebar-frame"
        data-platform={platform}
        data-open={open ? "true" : "false"}
        data-resizing={dragging ? "true" : "false"}
        style={
          effectiveWidth !== undefined ? { width: effectiveWidth } : undefined
        }
        className={cn(
          "relative flex h-full shrink-0 overflow-hidden",
          !dragging &&
            "transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none",
          open ? "opacity-100" : "pointer-events-none opacity-0",
          !resizable && (open ? "w-[68px] lg:w-[268px]" : "w-0"),
        )}
      >
        <div
          ref={innerRef}
          aria-hidden={!open}
          inert={!open || undefined}
          className="flex h-full min-w-0 flex-1 overflow-hidden"
          style={
            resizable
              ? { minWidth: `${sidebarWidth}px`, width: `${sidebarWidth}px` }
              : undefined
          }
        >
          {children}
        </div>
      </div>

      {resizable && open && (
        <hr
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t("sidebar.resizeHandle")}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={maxNow}
          aria-valuenow={sidebarWidth}
          data-testid="sidebar-resize-handle"
          onPointerDown={handlePointerDown}
          onKeyDown={handleKeyDown}
          className={cn(
            "relative z-20 m-0 flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center border-0 bg-transparent outline-none",
            "after:pointer-events-none after:absolute after:inset-y-3 after:w-0.5 after:rounded-full after:bg-ring after:opacity-0 after:transition-opacity",
            "hover:after:opacity-100 focus-visible:after:opacity-100",
            dragging && "after:opacity-100",
          )}
        />
      )}
    </TooltipProvider>
  );
}
