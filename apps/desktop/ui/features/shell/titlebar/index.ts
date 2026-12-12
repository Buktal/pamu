/**
 * Narrow facade for window title bar, platform caption controls, notice banners, help menu, and About dialog.
 */

export {
  VersionCopyButton,
  type VersionCopyButtonProps,
} from "@/components/VersionCopyButton";
export { WindowControls } from "@/components/WindowControls";
export { AboutDialog, AboutDialogBody } from "./AboutDialog";
export { TitleBar, type TitleBarThreadChrome } from "./TitleBar";
export {
  type HelpMenuUpdateAction,
  resolveHelpMenuUpdateAction,
  TitleBarHelpMenu,
  TitleBarHelpMenuItems,
  type TitleBarHelpMenuProps,
  TitleBarHelpMenuView,
} from "./TitleBarHelpMenu";
