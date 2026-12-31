/**
 * Shared leading and trailing header padding helpers reserving space for pinned
 * non-sliding shell top-left and top-right chrome anchors.
 */

export type HeaderReservedLeftSlot = "none" | "toggle" | "toggle-and-new";
export type HeaderReservedRightSlot =
  "none" | "toggle" | "window-controls" | "both";

// Resolves the leading padding class matching the pinned shell top-left chrome slot.
export function resolveLeftHeaderReserveClass(
  slot: HeaderReservedLeftSlot,
  isMac: boolean,
): string {
  switch (slot) {
    case "toggle-and-new":
      return isMac ? "pl-36" : "pl-18";
    case "toggle":
      return isMac ? "pl-28" : "pl-10";
    default:
      return "";
  }
}

// Resolves the trailing padding class matching the pinned shell top-right chrome slot.
export function resolveRightHeaderReserveClass(
  slot: HeaderReservedRightSlot,
): string {
  switch (slot) {
    case "both":
      return "pr-32";
    case "window-controls":
      return "pr-25";
    case "toggle":
      return "pr-10";
    default:
      return "";
  }
}
