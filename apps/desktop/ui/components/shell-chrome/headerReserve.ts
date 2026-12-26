/**
 * Shared trailing header padding helper reserving space for pinned non-sliding shell top-right chrome.
 */

export type HeaderReservedRightSlot =
  "none" | "toggle" | "window-controls" | "both";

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
