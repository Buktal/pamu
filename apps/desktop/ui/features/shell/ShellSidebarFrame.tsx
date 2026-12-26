/**
 * Platform-aware shell frame geometry helpers and resizable animated left sidebar frame.
 * Supports smooth 200ms open/close transitions, zero-reflow pointer drag resizing (264px to 50%
 * viewport width), keyboard 16px stepping with Home/End bounds, and 300ms debounced narrow-window
 * auto-collapse.
 */

import type { HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clampSidebarWidth,
  MIN_SIDEBAR_WIDTH,
  resolveMaxSidebarWidth,
  SIDEBAR_KEYBOARD_STEP,
  useLayoutStore,
} from "@/state";

export interface ResizableSidebarFrameProps {
  open: boolean;
  resizable: boolean;
  platform: HostPlatform;
  /** Collapses the sidebar smoothly to a 68px icon rail below `lg` (`< 1024px`). */
  compactBelowLg?: boolean;
  children: ReactNode;
}

// Reads the current viewport width safely across browser and SSR environments.
function readViewportWidth(): number | undefined {
  return typeof window !== "undefined" ? window.innerWidth : undefined;
}

// Wraps the workspace or settings sidebar with 200ms open/close animation and direct-DOM drag resize.
export function ResizableSidebarFrame({
  open,
  resizable,
  platform,
  compactBelowLg = false,
  children,
}: ResizableSidebarFrameProps) {
  const { t } = useTranslation();
  const sidebarWidth = useLayoutStore((state) => state.sidebarWidth);
  const setSidebarWidth = useLayoutStore((state) => state.setSidebarWidth);
  const stepSidebarWidth = useLayoutStore((state) => state.stepSidebarWidth);
  const setSidebarResizing = useLayoutStore(
    (state) => state.setSidebarResizing,
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const prevResizableRef = useRef(resizable);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const [dragging, setDragging] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number | undefined>(() =>
    readViewportWidth(),
  );
  const [, setViewSwapTick] = useState(0);

  const viewSwapping = prevResizableRef.current !== resizable;
  // Keeps transition suppression active across paint frames when switching Workspace <-> Settings.
  useEffect(() => {
    if (prevResizableRef.current === resizable) return;
    prevResizableRef.current = resizable;
    if (typeof window === "undefined") {
      setViewSwapTick((tick) => tick + 1);
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      setViewSwapTick((tick) => tick + 1);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [resizable]);

  // Live-clamps rendered sidebar width immediately on window resize so Settings never traps at 500px on 800x560.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => setViewportWidth(window.innerWidth);
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Releases any active pointer-drag listeners and resize flag if the frame unmounts mid-drag.
  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLHRElement>) => {
    if (!resizable || !open) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID.
    }
    const startX = event.clientX;
    const startWidth =
      containerRef.current?.offsetWidth ??
      clampSidebarWidth(sidebarWidth, readViewportWidth());
    let latestWidth = startWidth;
    setDragging(true);
    setSidebarResizing(true);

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
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      try {
        if (handle.hasPointerCapture(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore capture release errors on detached handles.
      }
      activeDragCleanupRef.current = null;
      setDragging(false);
      setSidebarResizing(false);
    };
    const onUp = () => {
      cleanup();
      setSidebarWidth(latestWidth, window.innerWidth);
    };
    activeDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", onUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLHRElement>) => {
    if (!resizable || !open) return;
    const viewport = readViewportWidth();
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

  const clampedWidth = clampSidebarWidth(sidebarWidth, viewportWidth);
  const effectiveWidth = open ? `${clampedWidth}px` : "0px";
  const maxNow = resolveMaxSidebarWidth(viewportWidth);

  return (
    <>
      <div
        ref={containerRef}
        data-testid="shell-sidebar-frame"
        data-platform={platform}
        data-open={open ? "true" : "false"}
        data-resizing={dragging ? "true" : "false"}
        data-compact-below-lg={compactBelowLg ? "true" : undefined}
        style={
          compactBelowLg && open
            ? ({
                "--sidebar-frame-width": `${clampedWidth}px`,
              } as React.CSSProperties)
            : { width: effectiveWidth }
        }
        className={cn(
          "relative flex h-full shrink-0 overflow-hidden",
          compactBelowLg && open && "w-(--sidebar-frame-width) max-lg:w-17",
          dragging || viewSwapping
            ? "transition-none"
            : "transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none",
          open ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <div
          ref={innerRef}
          aria-hidden={!open}
          inert={!open || undefined}
          className={cn(
            "flex h-full min-w-0 flex-1 overflow-hidden",
            compactBelowLg &&
              open &&
              "w-(--sidebar-frame-width) min-w-(--sidebar-frame-width) max-lg:w-17 max-lg:min-w-17",
          )}
          style={
            compactBelowLg && open
              ? undefined
              : { minWidth: `${clampedWidth}px`, width: `${clampedWidth}px` }
          }
        >
          {children}
        </div>
      </div>

      {resizable && open ? (
        <hr
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t("sidebar.resizeHandle")}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={maxNow}
          aria-valuenow={clampedWidth}
          data-testid="sidebar-resize-handle"
          onPointerDown={handlePointerDown}
          onKeyDown={handleKeyDown}
          className={cn(
            "relative z-20 m-0 flex h-full w-1 shrink-0 touch-none cursor-col-resize select-none items-center justify-center border-0 bg-transparent outline-none",
            "before:absolute before:inset-y-0 before:-inset-x-1 before:content-['']",
            "after:pointer-events-none after:absolute after:inset-y-3 after:w-0.5 after:rounded-full after:bg-border-hover after:opacity-0 after:transition-opacity",
            "hover:after:opacity-100 focus-visible:after:bg-ring focus-visible:after:opacity-100",
            dragging && "after:bg-ring after:opacity-100",
          )}
        />
      ) : !resizable && open ? (
        <div
          aria-hidden="true"
          data-testid="sidebar-static-spacer"
          className="h-full w-1 shrink-0"
        />
      ) : null}
    </>
  );
}
