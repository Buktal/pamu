/**
 * Test-only scoped transport injection seam for `ui/agent/`.
 * Imported exclusively by `*.test.ts` suites; never imported by production runtime code.
 * Every unmocked transport method fails loudly with the exact transport and method name
 * so tests stay isolated without sharing any global mutable fake backend state.
 */
import type { CommandFailureCode } from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  type AgentTransport,
  type DesktopTransport,
  type ShellTransport,
  setDesktopTransportOverride,
  type UnlistenFn,
} from "@/agent/transport";

/** Typed per-test event channel supporting transport subscriptions and deterministic emissions. */
export interface TestEventChannel<T> {
  subscribe: (listener: (payload: T) => void) => Promise<UnlistenFn>;
  emit: (payload: T) => void;
  listenerCount: () => number;
}

/** Options accepted by `installTestTransports` to scope narrow transport overrides for one test. */
export interface TestTransportOverrides {
  agent?: Partial<AgentTransport>;
  shell?: Partial<ShellTransport>;
}

// Wraps partial transport method overrides in a fail-loud Proxy naming any unexpected method call.
function createFailLoudTransportStub<T extends object>(
  transportName: string,
  overrides: Partial<T>,
): T {
  return new Proxy(overrides as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      // Preserve standard JS protocol/inspection properties (Promise resolution, JSON, symbols).
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") {
        return Reflect.get(target, prop, receiver);
      }
      if (prop in target && target[prop] !== undefined) {
        return target[prop];
      }
      return () => {
        throw new Error(
          `Unexpected ${transportName}.${prop}() call in test; provide an explicit stub override.`,
        );
      };
    },
  }) as T;
}

// Installs one per-test DesktopTransport override merging the agent and shell stubs and returns a restore callback.
export function installTestTransports(
  overrides: TestTransportOverrides = {},
): () => void {
  const previous = setDesktopTransportOverride(
    createFailLoudTransportStub<DesktopTransport>("DesktopTransport", {
      ...overrides.agent,
      ...overrides.shell,
    }),
  );

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    setDesktopTransportOverride(previous);
  };
}

// Clears the active per-test transport override so tests leave zero residual hooks behind.
export function resetTestTransports(): void {
  setDesktopTransportOverride(null);
}

// Creates an isolated per-test event channel compatible with `Promise<UnlistenFn>` transport listeners.
export function createEventChannel<T>(): TestEventChannel<T> {
  const listeners = new Set<(payload: T) => void>();
  return {
    subscribe: async (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (payload) => {
      for (const listener of [...listeners]) {
        listener(payload);
      }
    },
    listenerCount: () => listeners.size,
  };
}

// Builds a typed `CommandFailure` error with a stable Rust-exported `CommandFailureCode` for test stubs.
export function createCommandFailure(
  code: CommandFailureCode,
  detail: string | null = code,
  errorId: string | null = null,
): CommandFailure {
  return new CommandFailure({
    code,
    detail,
    errorId,
    message: detail ?? code,
  });
}
