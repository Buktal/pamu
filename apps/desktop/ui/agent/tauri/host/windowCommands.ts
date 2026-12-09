/**
 * Window command shard of the Tauri desktop adapter host side.
 * Maps the native window controls, maximize tracking, drag-and-drop payloads, and menu commands onto
 * the window port of the injectable `TauriBridge` and the host menu event.
 */
import { MENU_ACTION_EVENT } from "@pamu/contracts";
import { isMenuAction } from "../../eventGuards";
import type { ShellTransport } from "../../transport";
import { listenGuarded, type TauriBridge } from "../bridge";

/** Native window control, drag-drop, and menu commands of the host seam. */
export type WindowCommands = Pick<
  ShellTransport,
  | "minimizeWindow"
  | "toggleMaximizeWindow"
  | "closeWindow"
  | "subscribeWindowMaximized"
  | "subscribeDragDrop"
  | "subscribeMenuActions"
>;

// Creates the window command shard bound to `bridge`.
export function createWindowCommands(bridge: TauriBridge): WindowCommands {
  return {
    // Minimizes the primary desktop window.
    minimizeWindow: async () => {
      await bridge.getCurrentWindow().minimize();
    },
    // Toggles the primary desktop window between maximized and restored states.
    toggleMaximizeWindow: async () => {
      const current = bridge.getCurrentWindow();
      await current.toggleMaximize();
      return current.isMaximized();
    },
    // Closes the primary desktop window.
    closeWindow: async () => {
      await bridge.getCurrentWindow().close();
    },
    // Subscribes to native window resize events so custom window controls reflect maximize state.
    subscribeWindowMaximized: async (onChange) => {
      const current = bridge.getCurrentWindow();
      onChange(await current.isMaximized());
      // Reports the maximize state after every native resize.
      return current.onResized(async () => {
        onChange(await current.isMaximized());
      });
    },
    // Subscribes to native OS file drag-and-drop events delivered over the primary desktop window.
    subscribeDragDrop: (onEvent) =>
      bridge.getCurrentWindow().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "leave") {
          onEvent({ type: "leave" });
          return;
        }
        if (payload.type === "over") {
          onEvent({
            type: "over",
            paths: [],
            position: payload.position,
          });
          return;
        }
        onEvent({
          type: payload.type,
          paths: payload.paths,
          position: payload.position,
        });
      }),
    // Subscribes to native menu commands dispatched by the desktop host (primarily macOS app menu).
    subscribeMenuActions: (onAction) =>
      listenGuarded(bridge, MENU_ACTION_EVENT, isMenuAction, onAction),
  };
}
