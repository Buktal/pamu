/**
 * Controlled Tauri IPC runtime adapter for the desktop UI.
 * Together with the `tauri-specta`-generated `@pamu/contracts` bindings (`bindings.ts`),
 * this module forms the sole `@tauri-apps/api/*` boundary: exposes `unwrapCommand` /
 * `unwrapVoidCommand` (single-point `CommandFailure` decoding), `listenEvent` over the
 * authoritative `HostEventMap`, channel/window helpers, and an optional test bridge override.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  BROWSER_PREVIEW_EVENT,
  type CommandFailureEnvelope,
  DEEP_LINK_RECEIVED_EVENT,
  EXIT_PROMPT_DISMISSED_EVENT,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  GIT_CHANGED_EVENT,
  HOST_WAKE_EVENT,
  events as ipcEvents,
  MENU_ACTION_EVENT,
  NOTIFICATION_CLICKED_EVENT,
  PROVIDER_AUTH_CHANGED_EVENT,
  RUNTIME_QUOTA_UPDATED_EVENT,
  RUNTIME_THREAD_ACTIVITY_EVENT,
  SCHEDULED_TASKS_CHANGED_EVENT,
  THREADS_AUTO_ARCHIVED_EVENT,
  UPDATER_STATE_EVENT,
  WORKSPACE_DIRS_CHANGED_EVENT,
  WORKSPACE_LAUNCH_REQUESTED_EVENT,
  WORKTREE_CREATION_PROGRESS_EVENT,
} from "@pamu/contracts";
import { Channel, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow as getNativeCurrentWindow } from "@tauri-apps/api/window";
import { decodeCommandFailure } from "./errors";
import type { UnlistenFn } from "./transport";

/** Streaming message channel contract matching `@tauri-apps/api/core`'s `Channel<T>`. */
export interface TauriChannel<T> {
  onmessage: (response: T) => void;
}

/** Result union returned by `tauri-specta` v2 generated command wrappers (`ErrorHandlingMode::Result`). */
export type SpectaCommandResult<T> =
  | { status: "ok"; data: T }
  | { status: "error"; error: CommandFailureEnvelope };

/**
 * Drag-and-drop event envelope matching `@tauri-apps/api/window`'s `Window.onDragDropEvent`.
 * Positions are plain `{ x, y }` objects as delivered across Tauri IPC.
 */
export interface TauriWindowDragDropEvent {
  payload:
    | {
        type: "enter" | "drop";
        paths: string[];
        position: { x: number; y: number };
      }
    | {
        type: "over";
        position: { x: number; y: number };
      }
    | {
        type: "leave";
      };
}

/** Narrow window control port matching the `@tauri-apps/api/window` subset used by Pamu. */
export interface TauriWindowPort {
  minimize(): Promise<void>;
  isMinimized(): Promise<boolean>;
  toggleMaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  close(): Promise<void>;
  onResized(handler: () => void | Promise<void>): Promise<UnlistenFn>;
  onDragDropEvent(
    handler: (event: TauriWindowDragDropEvent) => void,
  ): Promise<UnlistenFn>;
}

/** Injectable low-level Tauri runtime port bound in production and overridden in bridge tests. */
export interface TauriBridge {
  createChannel<T>(): TauriChannel<T>;
  getCurrentWindow(): TauriWindowPort;
  isTauri(): boolean;
  randomUUID(): string;
}

/** Authoritative map from host event names to their generated `tauri-specta` v2 event binding keys. */
const HOST_EVENT_BINDING_KEYS = {
  [ANTIGRAVITY_AUTH_EVENT]: "pamuAntigravityAuthEvent",
  [BROWSER_PREVIEW_EVENT]: "pamuBrowserPreviewEvent",
  [DEEP_LINK_RECEIVED_EVENT]: "pamuDeepLinkReceived",
  [EXIT_PROMPT_DISMISSED_EVENT]: "pamuExitPromptDismissed",
  [EXIT_PROMPT_EVENT]: "pamuExitRequested",
  [EXIT_SETTLING_EVENT]: "pamuExitSettling",
  [GIT_CHANGED_EVENT]: "pamuGitChanged",
  [HOST_WAKE_EVENT]: "pamuHostWake",
  [MENU_ACTION_EVENT]: "pamuMenuAction",
  [NOTIFICATION_CLICKED_EVENT]: "pamuNotificationClicked",
  [PROVIDER_AUTH_CHANGED_EVENT]: "pamuProviderAuthChanged",
  [RUNTIME_QUOTA_UPDATED_EVENT]: "pamuRuntimeQuotaUpdated",
  [RUNTIME_THREAD_ACTIVITY_EVENT]: "pamuRuntimeThreadActivity",
  [SCHEDULED_TASKS_CHANGED_EVENT]: "pamuScheduledTasksChanged",
  [THREADS_AUTO_ARCHIVED_EVENT]: "pamuThreadsAutoArchived",
  [UPDATER_STATE_EVENT]: "pamuUpdaterState",
  [WORKSPACE_DIRS_CHANGED_EVENT]: "pamuWorkspaceDirsChanged",
  [WORKSPACE_LAUNCH_REQUESTED_EVENT]: "pamuWorkspaceLaunchRequested",
  [WORKTREE_CREATION_PROGRESS_EVENT]: "pamuWorktreeCreationProgress",
} as const satisfies Record<string, keyof typeof ipcEvents>;

type MissingGeneratedHostEvent = Exclude<
  keyof typeof ipcEvents,
  (typeof HOST_EVENT_BINDING_KEYS)[keyof typeof HOST_EVENT_BINDING_KEYS]
>;

// Compile-time exhaustiveness guard: fails `tsc -b` if Rust exports an event unmapped in `bridge.ts`.
const ALL_GENERATED_HOST_EVENTS_MAPPED: MissingGeneratedHostEvent extends never
  ? true
  : never = true;
void ALL_GENERATED_HOST_EVENTS_MAPPED;

type GeneratedEventPayload<K extends keyof typeof ipcEvents> = Parameters<
  Parameters<(typeof ipcEvents)[K]["listen"]>[0]
>[0] extends {
  payload: infer TPayload;
}
  ? TPayload
  : never;

/** Typed map from Rust-emitted desktop event names to their generated `tauri-specta` payload types. */
export type HostEventMap = {
  [K in keyof typeof HOST_EVENT_BINDING_KEYS]: GeneratedEventPayload<
    (typeof HOST_EVENT_BINDING_KEYS)[K]
  >;
};

/** Union of all known desktop host event names. */
export type HostEventName = keyof HostEventMap;

/** Production Tauri bridge bound directly to `@tauri-apps/api/*`. */
export const defaultTauriBridge: TauriBridge = {
  createChannel: <T>() => new Channel<T>(),
  getCurrentWindow: () => getNativeCurrentWindow(),
  isTauri: () => isTauri(),
  randomUUID: () => crypto.randomUUID(),
};

let tauriBridgeOverride: TauriBridge | null = null;

// Returns the active bridge override or the production Tauri bridge.
export function getTauriBridge(): TauriBridge {
  return tauriBridgeOverride ?? defaultTauriBridge;
}

// Sets or clears a scoped TauriBridge override for tests and returns the previous override.
export function setTauriBridgeOverride(
  bridge: TauriBridge | null,
): TauriBridge | null {
  const previous = tauriBridgeOverride;
  tauriBridgeOverride = bridge;
  return previous;
}

// Returns whether the UI is currently running inside the native Tauri desktop WebView.
export function isDesktopHost(bridge: TauriBridge = getTauriBridge()): boolean {
  return bridge.isTauri();
}

// Executes one generated `tauri-specta` command and decodes every failure envelope or rejection once into `CommandFailure`.
export async function unwrapCommand<T>(
  call: () => Promise<SpectaCommandResult<T>>,
): Promise<T> {
  try {
    const result = await call();
    if (result.status === "error") {
      throw decodeCommandFailure(result.error);
    }
    return result.data;
  } catch (error) {
    throw decodeCommandFailure(error);
  }
}

// Executes one void-returning generated `tauri-specta` command and discards its unit `null` payload.
export async function unwrapVoidCommand(
  call: () => Promise<SpectaCommandResult<null>>,
): Promise<void> {
  await unwrapCommand(call);
}

// Executes one host promise (event subscription or window control) and decodes rejections into `CommandFailure`.
export async function unwrapHostPromise<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw decodeCommandFailure(error);
  }
}

// Subscribes to one typed in-process Rust host event through the generated `tauri-specta` event binding.
export function listenEvent<K extends HostEventName>(
  event: K,
  onPayload: (payload: HostEventMap[K]) => void,
): Promise<UnlistenFn> {
  const binding = ipcEvents[HOST_EVENT_BINDING_KEYS[event]];
  return unwrapHostPromise(() =>
    binding.listen((received) => {
      onPayload(received.payload as HostEventMap[K]);
    }),
  );
}

// Creates a typed streaming channel compatible with `tauri-specta` `Channel<T>` command parameters.
export function createChannel<T>(): Channel<T> {
  return getTauriBridge().createChannel<T>() as Channel<T>;
}

// Returns the primary desktop window control port.
export function getCurrentWindow(): TauriWindowPort {
  return getTauriBridge().getCurrentWindow();
}

// Generates a unique subscription identifier using the active bridge.
export function randomUUID(): string {
  return getTauriBridge().randomUUID();
}
