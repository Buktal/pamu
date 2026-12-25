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
    "rect",
    { x: "5", y: "5", width: "14", height: "14", rx: "2", key: "frame" },
  ],
]);

/** Dedicated desktop window restore icon inheriting `currentColor` and provider stroke width. */
export const WindowRestoreIcon = createLucideIcon("WindowRestore", [
  ["path", { d: "M9 5H17A2 2 0 0 1 19 7V15", key: "back" }],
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
