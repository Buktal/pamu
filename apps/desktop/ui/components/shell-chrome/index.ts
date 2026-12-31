/**
 * Export facade for desktop shell chrome components shared across Workspace and Settings views.
 * Groups brand emblems, the shared sidebar header and footer, and Win/Linux window caption controls.
 */

export { BrandBadge } from "./BrandMark";
export {
  type HeaderReservedLeftSlot,
  type HeaderReservedRightSlot,
  resolveLeftHeaderReserveClass,
  resolveRightHeaderReserveClass,
} from "./headerReserve";
export { ShellSidebarFooter } from "./ShellSidebarFooter";
export { ShellSidebarHeader } from "./ShellSidebarHeader";
export { WindowControls } from "./WindowControls";
