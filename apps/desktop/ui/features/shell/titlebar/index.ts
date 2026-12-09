/**
 * Narrow facade for window title bar, platform caption controls, notice banners, help menu, and About dialog.
 */
export { AboutDialog, AboutDialogBody } from "./AboutDialog";
export { ShellNoticeBanners } from "./ShellNoticeBanners";
export { TitleBar, type TitleBarThreadChrome } from "./TitleBar";
export {
  type HelpMenuUpdateAction,
  resolveHelpMenuUpdateAction,
  TitleBarHelpMenu,
  TitleBarHelpMenuItems,
  type TitleBarHelpMenuProps,
  TitleBarHelpMenuView,
} from "./TitleBarHelpMenu";
export {
  VersionCopyButton,
  type VersionCopyButtonProps,
} from "./VersionCopyButton";
export { WindowControls } from "./WindowControls";
