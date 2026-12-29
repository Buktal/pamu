/**
 * Renders the shared top-left sidebar header across Workspace and Settings modes.
 * Applies the platform top inset (`mt-1.5` on Windows, `mt-1` on macOS/Linux) so the `h-12` header
 * aligns vertically with `TitleBar` and keeps the top-left brand emblem at identical coordinates
 * across expanded Workspace, collapsed TitleBar, and Settings views.
 */

import type { HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import type { ReactNode } from "react";
import { BrandBadge } from "./BrandMark";

export interface ShellSidebarHeaderProps {
  platform: HostPlatform;
  hideBrandBadge?: boolean;
  children?: ReactNode;
  className?: string;
  testId?: string;
}

// Shared top-left drag header keeping brand emblem placement fixed across Workspace and Settings sidebars.
export function ShellSidebarHeader({
  platform,
  hideBrandBadge = false,
  children,
  className,
  testId = "shell-sidebar-header",
}: ShellSidebarHeaderProps) {
  const isWindows = platform === "windows";
  const isMac = platform === "macos";

  return (
    <div
      data-tauri-drag-region
      data-testid={testId}
      data-platform={platform}
      className={cn(
        "flex h-12 shrink-0 items-center justify-start gap-1 px-3",
        isWindows ? "mt-1.5" : "mt-1",
        isMac && "pl-20",
        className,
      )}
    >
      {children ??
        (!hideBrandBadge && (
          <span className="flex size-7 items-center justify-center">
            <BrandBadge variant="monochrome" />
          </span>
        ))}
    </div>
  );
}
