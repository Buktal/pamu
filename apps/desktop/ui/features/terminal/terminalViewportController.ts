/**
 * Framework-agnostic controller for `TerminalViewport` governing attach/detach lifecycle,
 * snapshot replay `onData` suppression, slow-consumer `resyncRequired` re-attachment,
 * and drag-throttled/deduplicated/serialized `fitAddon.fit()` + PTY resize IPC.
 */
import {
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalSessionInfo,
  type TerminalSnapshot,
  type TerminalStreamEvent,
} from "@pamu/contracts";
import type { TerminalAttachmentHandle } from "@/agent/transport";
import {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  type TerminalKeyDecision,
} from "./terminalInputHelpers";

export {
  evaluateTerminalKeyEvent,
  openTerminalWebLink,
  type TerminalKeyDecision,
};

export const TERMINAL_RESIZE_THROTTLE_MS = 160;

export type TerminalConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export interface TerminalDimensions {
  cols: number;
  rows: number;
}

export interface XtermLike {
  write(data: string, callback?: () => void): void;
  reset(): void;
  clear(): void;
  focus(): void;
  hasSelection(): boolean;
  getSelection(): string;
  clearSelection(): void;
  onData(listener: (data: string) => void): { dispose(): void };
}

export interface TerminalViewportTransport {
  attachTerminal(
    terminalId: string,
    onEvent: (event: TerminalStreamEvent) => void,
  ): Promise<TerminalAttachmentHandle>;
  writeTerminal(params: { terminalId: string; data: string }): Promise<void>;
  resizeTerminal(params: {
    terminalId: string;
    cols: number;
    rows: number;
  }): Promise<TerminalSessionInfo>;
}

export interface TerminalTimerDriver {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TerminalViewportControllerOptions {
  term: XtermLike;
  transport: TerminalViewportTransport;
  fit?: () => TerminalDimensions | null;
  onSessionChange?: (session: TerminalSessionInfo) => void;
  onConnectionStateChange?: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onClosed?: (terminalId: string) => void;
  onWriteError?: (error: unknown) => void;
  resizeThrottleMs?: number;
  timers?: TerminalTimerDriver;
}

const defaultTimers: TerminalTimerDriver = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/**
 * Coordinates one live `TerminalViewport` instance against the backend terminal stream.
 * Guarantees replay `onData` suppression, automatic resync re-attach, drag-throttled fit(),
 * and deduplicated serialized PTY resize IPC.
 */
export class TerminalViewportController {
  private readonly term: XtermLike;
  private readonly transport: TerminalViewportTransport;
  private readonly fit?: () => TerminalDimensions | null;
  private readonly onSessionChange?: (session: TerminalSessionInfo) => void;
  private readonly onConnectionStateChange?: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  private readonly onClosed?: (terminalId: string) => void;
  private readonly onWriteError?: (error: unknown) => void;
  private readonly resizeThrottleMs: number;
  private readonly timers: TerminalTimerDriver;

  private readonly dataDisposable: { dispose(): void };
  private disposed = false;
  private activeTerminalId: string | null = null;
  private currentSession: TerminalSessionInfo | null = null;
  private activeHandle: TerminalAttachmentHandle | null = null;
  private attachGeneration = 0;
  private snapshotAppliedGeneration = 0;
  private lastSeq = 0;
  private replayingSnapshot = false;
  private bufferedOutputDuringReplay: string[] = [];

  private lastSentDims: TerminalDimensions | null = null;
  private pendingResizeDims: TerminalDimensions | null = null;
  private fitTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeInFlight = false;

  // Initializes viewport bindings and registers the single xterm `onData` forwarder.
  constructor(options: TerminalViewportControllerOptions) {
    this.term = options.term;
    this.transport = options.transport;
    this.fit = options.fit;
    this.onSessionChange = options.onSessionChange;
    this.onConnectionStateChange = options.onConnectionStateChange;
    this.onClosed = options.onClosed;
    this.onWriteError = options.onWriteError;
    this.resizeThrottleMs =
      options.resizeThrottleMs ?? TERMINAL_RESIZE_THROTTLE_MS;
    this.timers = options.timers ?? defaultTimers;

    this.dataDisposable = this.term.onData((data) => {
      this.handleTerminalInput(data);
    });
  }

  // Returns whether snapshot replay is currently suppressing xterm `onData` forwarding.
  public isReplayingSnapshot(): boolean {
    return this.replayingSnapshot;
  }

  // Returns the latest known session metadata for the currently attached terminal.
  public getSession(): TerminalSessionInfo | null {
    return this.currentSession;
  }

  // Attaches to one backend terminal session, replaying its bounded snapshot before streaming output.
  public async attach(
    terminalId: string,
    options?: { reconnecting?: boolean; droppedBytes?: number },
  ): Promise<void> {
    if (this.disposed) return;

    const generation = ++this.attachGeneration;
    this.clearTimers();
    this.lastSentDims = null;
    this.pendingResizeDims = null;
    this.bufferedOutputDuringReplay = [];
    this.replayingSnapshot = false;
    this.lastSeq = 0;
    this.activeTerminalId = terminalId;

    await this.detachCurrentHandle();
    if (this.disposed || generation !== this.attachGeneration) {
      return;
    }

    this.onConnectionStateChange?.(
      options?.reconnecting ? "reconnecting" : "connecting",
      options?.droppedBytes !== undefined
        ? { droppedBytes: options.droppedBytes }
        : undefined,
    );

    try {
      const handle = await this.transport.attachTerminal(
        terminalId,
        (event) => {
          this.handleStreamEvent(generation, event);
        },
      );

      if (this.disposed || generation !== this.attachGeneration) {
        await handle.detach().catch(() => {});
        return;
      }

      this.activeHandle = handle;

      // Apply returned snapshot if the transport did not push a `snapshot` stream frame synchronously.
      if (this.snapshotAppliedGeneration !== generation) {
        this.applySnapshot(generation, handle.snapshot);
      }
    } catch (error) {
      if (this.disposed || generation !== this.attachGeneration) {
        return;
      }
      const message =
        error instanceof Error
          ? error.message
          : String(error ?? "Attach failed");
      this.onConnectionStateChange?.("error", { errorMessage: message });
    }
  }

  // Detaches the active stream subscription while keeping the backend PTY session alive.
  public async detach(): Promise<void> {
    this.attachGeneration += 1;
    this.clearTimers();
    this.activeTerminalId = null;
    this.currentSession = null;
    this.replayingSnapshot = false;
    this.bufferedOutputDuringReplay = [];
    this.lastSentDims = null;
    this.pendingResizeDims = null;
    await this.detachCurrentHandle();
    this.onConnectionStateChange?.("idle");
  }

  // Writes explicit user text (e.g. clipboard paste) to the active running session.
  public async writeInput(data: string): Promise<void> {
    if (this.disposed || !data) return;
    if (!this.canSendInput()) return;
    const terminalId = this.activeTerminalId;
    if (!terminalId) return;
    try {
      await this.transport.writeTerminal({ terminalId, data });
    } catch (error) {
      this.onWriteError?.(error);
    }
  }

  // Runs `fit()` and resizes the PTY immediately outside drag, or throttles both `fit()` and PTY resize during drag.
  public requestFit(options?: {
    dragging?: boolean;
    immediate?: boolean;
  }): void {
    if (this.disposed || !this.activeTerminalId || !this.fit) return;

    if (options?.immediate || !options?.dragging) {
      this.clearFitTimer();
      this.executeFitAndResize();
      return;
    }

    // During active vertical drag, throttle `fitAddon.fit()` itself to at most once per window.
    if (this.fitTimer === null) {
      this.fitTimer = this.timers.setTimeout(() => {
        this.fitTimer = null;
        this.executeFitAndResize();
      }, this.resizeThrottleMs);
    }
  }

  // Cancels any armed drag-fit timer and immediately runs `fit()` + PTY resize when dragging finishes.
  public flushFit(): void {
    this.requestFit({ immediate: true });
  }

  // Schedules a PTY resize with drag throttling (~160 ms), dimension deduplication, and in-flight serialization.
  public scheduleResize(
    dims: TerminalDimensions,
    options?: { dragging?: boolean; immediate?: boolean },
  ): void {
    if (this.disposed || !this.activeTerminalId) return;
    const cols = Math.floor(dims.cols);
    const rows = Math.floor(dims.rows);
    if (
      !Number.isFinite(cols) ||
      !Number.isFinite(rows) ||
      cols < TERMINAL_MIN_COLS ||
      rows < TERMINAL_MIN_ROWS
    ) {
      return;
    }

    const target: TerminalDimensions = { cols, rows };
    if (
      this.lastSentDims &&
      this.lastSentDims.cols === target.cols &&
      this.lastSentDims.rows === target.rows &&
      !this.resizeInFlight
    ) {
      this.pendingResizeDims = null;
      this.clearResizeTimer();
      return;
    }

    this.pendingResizeDims = target;

    if (options?.immediate || !options?.dragging) {
      this.clearResizeTimer();
      this.pumpResizeQueue();
      return;
    }

    // During active vertical drag, keep at most one throttle timer armed per window.
    if (this.resizeTimer === null) {
      this.resizeTimer = this.timers.setTimeout(() => {
        this.resizeTimer = null;
        this.pumpResizeQueue();
      }, this.resizeThrottleMs);
    }
  }

  // Flushes any throttled resize immediately when a drag gesture finishes.
  public flushResize(latestDims?: TerminalDimensions): void {
    if (latestDims) {
      this.scheduleResize(latestDims, { immediate: true });
      return;
    }
    this.clearResizeTimer();
    this.pumpResizeQueue();
  }

  // Disposes xterm listeners, pending timers, and detaches the active backend stream.
  public dispose(): void {
    this.disposed = true;
    this.attachGeneration += 1;
    this.clearTimers();
    this.dataDisposable.dispose();
    void this.detachCurrentHandle();
  }

  // Executes the injected `fit()` callback and forwards valid resulting dimensions to the serialized resize queue.
  private executeFitAndResize(): void {
    if (this.disposed || !this.activeTerminalId || !this.fit) return;
    const dims = this.fit();
    if (dims) {
      this.scheduleResize(dims, { immediate: true });
    }
  }

  // Checks whether the currently attached terminal accepts live stdin writes.
  private canSendInput(): boolean {
    if (!this.activeTerminalId || this.replayingSnapshot) return false;
    const status = this.currentSession?.status;
    return status === "running" || status === "starting";
  }

  // Forwards xterm `onData` payloads only outside snapshot replay and while the PTY is active.
  private handleTerminalInput(data: string): void {
    if (!this.canSendInput()) {
      return;
    }
    const terminalId = this.activeTerminalId;
    if (!terminalId || !data) {
      return;
    }
    void this.transport.writeTerminal({ terminalId, data }).catch((error) => {
      this.onWriteError?.(error);
    });
  }

  // Applies one bounded snapshot while suppressing `onData` forwarding until xterm finishes parsing it.
  private applySnapshot(generation: number, snapshot: TerminalSnapshot): void {
    if (this.disposed || generation !== this.attachGeneration) return;
    this.snapshotAppliedGeneration = generation;
    this.lastSeq = snapshot.seq;
    this.currentSession = snapshot.session;
    this.lastSentDims = {
      cols: snapshot.session.cols,
      rows: snapshot.session.rows,
    };
    this.onSessionChange?.(snapshot.session);

    this.replayingSnapshot = true;
    this.bufferedOutputDuringReplay = [];
    this.term.reset();

    const finishReplay = () => {
      if (this.disposed || generation !== this.attachGeneration) {
        return;
      }
      this.replayingSnapshot = false;
      const queued = this.bufferedOutputDuringReplay;
      this.bufferedOutputDuringReplay = [];
      for (const chunk of queued) {
        this.term.write(chunk);
      }
      this.onConnectionStateChange?.("connected");
      this.pumpResizeQueue();
    };

    if (snapshot.scrollback.length > 0) {
      this.term.write(snapshot.scrollback, finishReplay);
    } else {
      finishReplay();
    }
  }

  // Handles sequenced live stream frames from the active terminal subscription.
  private handleStreamEvent(
    generation: number,
    event: TerminalStreamEvent,
  ): void {
    if (this.disposed || generation !== this.attachGeneration) return;

    switch (event.type) {
      case "snapshot": {
        if (this.snapshotAppliedGeneration !== generation) {
          this.applySnapshot(generation, event.snapshot);
        }
        return;
      }
      case "output": {
        if (event.seq <= this.lastSeq) return;
        this.lastSeq = event.seq;
        if (this.replayingSnapshot) {
          this.bufferedOutputDuringReplay.push(event.data);
        } else {
          this.term.write(event.data);
        }
        return;
      }
      case "stateChanged": {
        if (event.seq > this.lastSeq) {
          this.lastSeq = event.seq;
        }
        this.currentSession = event.session;
        this.onSessionChange?.(event.session);
        return;
      }
      case "cleared": {
        if (event.seq > this.lastSeq) {
          this.lastSeq = event.seq;
        }
        this.bufferedOutputDuringReplay = [];
        this.term.clear();
        return;
      }
      case "resyncRequired": {
        if (event.seq > this.lastSeq) {
          this.lastSeq = event.seq;
        }
        const terminalId = this.activeTerminalId;
        if (terminalId) {
          void this.attach(terminalId, {
            reconnecting: true,
            droppedBytes: event.droppedBytes,
          });
        }
        return;
      }
      case "closed": {
        this.onClosed?.(event.terminalId);
        return;
      }
    }
  }

  // Serializes in-flight resize IPC calls so at most one resize request executes at a time.
  private pumpResizeQueue(): void {
    if (this.disposed || this.resizeInFlight || !this.activeTerminalId) {
      return;
    }
    const next = this.pendingResizeDims;
    if (!next) return;
    this.pendingResizeDims = null;

    if (
      this.lastSentDims &&
      this.lastSentDims.cols === next.cols &&
      this.lastSentDims.rows === next.rows
    ) {
      return;
    }

    const terminalId = this.activeTerminalId;
    const generation = this.attachGeneration;
    this.resizeInFlight = true;
    this.lastSentDims = next;

    void this.transport
      .resizeTerminal({
        terminalId,
        cols: next.cols,
        rows: next.rows,
      })
      .then((updated) => {
        if (!this.disposed && generation === this.attachGeneration) {
          this.currentSession = updated;
          this.onSessionChange?.(updated);
        }
      })
      .catch(() => {
        // Clear lastSentDims on error so a subsequent resize retry can re-attempt cleanly.
        if (generation === this.attachGeneration) {
          this.lastSentDims = null;
        }
      })
      .finally(() => {
        this.resizeInFlight = false;
        if (!this.disposed && generation === this.attachGeneration) {
          this.pumpResizeQueue();
        }
      });
  }

  // Cancels any armed drag-fit throttle timer.
  private clearFitTimer(): void {
    if (this.fitTimer !== null) {
      this.timers.clearTimeout(this.fitTimer);
      this.fitTimer = null;
    }
  }

  // Cancels any armed vertical-drag resize throttle timer.
  private clearResizeTimer(): void {
    if (this.resizeTimer !== null) {
      this.timers.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
  }

  // Cancels both drag-fit and PTY resize throttle timers.
  private clearTimers(): void {
    this.clearFitTimer();
    this.clearResizeTimer();
  }

  // Detaches and clears the current attachment handle safely.
  private async detachCurrentHandle(): Promise<void> {
    const handle = this.activeHandle;
    this.activeHandle = null;
    if (handle) {
      await handle.detach().catch(() => {});
    }
  }
}
