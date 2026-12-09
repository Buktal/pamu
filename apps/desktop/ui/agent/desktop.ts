/**
 * Single desktop backend entry for `ui/agent/`.
 * Binds the one production Tauri desktop adapter instance once and exposes it through a live
 * delegating object, so every entry module destructures its commands from this same binding while
 * automated tests install scoped per-test overrides through `test/support/transportHarness.ts`.
 */
import { isDesktopHost } from "./tauri/bridge";
import { tauriDesktopAdapter } from "./tauri/desktopAdapter";
import {
  type DesktopTransport,
  getDesktopTransportOverride,
} from "./transport";

export { isDesktopHost };

// Creates a stable object whose methods resolve `resolveTransport` on every call, so destructured
// functions keep dispatching to the active binding instead of a snapshot taken at import time.
function createDelegatingEntry<T extends object>(resolveTransport: () => T): T {
  const boundMethods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
  return new Proxy({} as T, {
    get(_target, prop) {
      // Symbols and thenables stay untouched so protocol checks never mint a command method.
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") {
        return undefined;
      }
      let bound = boundMethods.get(prop);
      if (!bound) {
        bound = (...args: unknown[]) => {
          const transport = resolveTransport();
          const method = Reflect.get(transport, prop) as unknown;
          if (typeof method !== "function") {
            throw new Error(
              `Desktop transport member "${String(prop)}" is not a callable method.`,
            );
          }
          return method.apply(transport, args);
        };
        boundMethods.set(prop, bound);
      }
      return bound;
    },
  });
}

/** Live backend entry resolving the per-test override or the production Tauri adapter at each call. */
export const desktopTransport: DesktopTransport = createDelegatingEntry(
  () => getDesktopTransportOverride() ?? tauriDesktopAdapter,
);
