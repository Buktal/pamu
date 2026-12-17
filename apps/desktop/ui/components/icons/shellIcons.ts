/**
 * Dedicated desktop shell and window icons constructed through Lucide's icon factory.
 * Shares a single stroke-width constant (`DEFAULT_LUCIDE_STROKE_WIDTH = 1.5`) injected via
 * `LucideProvider` at the application root so custom panel/window glyphs match standard Lucide icons.
 */

import { createLucideIcon, type IconNode } from "lucide-react";

/** Global stroke width injected through `LucideProvider` at the desktop shell root. */
export const DEFAULT_LUCIDE_STROKE_WIDTH = 1.5;

const PANEL_FRAME: IconNode[number] = [
  "path",
  {
    d: "M7 21H17C19.2091 21 21 19.2091 21 17V7C21 4.79086 19.2091 3 17 3H7C4.79086 3 3 4.79086 3 7V17C3 19.2091 4.79086 21 7 21Z",
    key: "frame",
  },
];

/** Dedicated desktop window maximize icon inheriting `currentColor` and provider stroke width. */
export const WindowMaximizeIcon = createLucideIcon("WindowMaximize", [
  [
    "path",
    {
      d: "M17.4444 5H6.55556C5.69645 5 5 5.69645 5 6.55556V17.4444C5 18.3036 5.69645 19 6.55556 19H17.4444C18.3036 19 19 18.3036 19 17.4444V6.55556C19 5.69645 18.3036 5 17.4444 5Z",
      key: "frame",
    },
  ],
]);

/** Dedicated desktop window restore icon inheriting `currentColor` and provider stroke width. */
export const WindowRestoreIcon = createLucideIcon("WindowRestore", [
  ["path", { d: "M9 5H13C16.3137 5 19 7.68629 19 11V15", key: "back" }],
  [
    "rect",
    { x: "5", y: "9", width: "10", height: "10", rx: "2", key: "front" },
  ],
]);

/** Left sidebar toggle icon representing the expanded sidebar state. */
export const PanelLeftExpandedIcon = createLucideIcon("PanelLeftExpanded", [
  PANEL_FRAME,
  ["path", { d: "M9 3V21", key: "divider" }],
]);

/** Left sidebar toggle icon representing the collapsed sidebar state. */
export const PanelLeftCollapsedIcon = createLucideIcon("PanelLeftCollapsed", [
  PANEL_FRAME,
  ["path", { d: "M7 7V17", key: "divider" }],
]);

/** Right workspace side-pane toggle icon representing the expanded pane state. */
export const PanelRightExpandedIcon = createLucideIcon("PanelRightExpanded", [
  PANEL_FRAME,
  ["path", { d: "M15 3V21", key: "divider" }],
]);

/** Right workspace side-pane toggle icon representing the collapsed pane state. */
export const PanelRightCollapsedIcon = createLucideIcon("PanelRightCollapsed", [
  PANEL_FRAME,
  ["path", { d: "M17 7V17", key: "divider" }],
]);
