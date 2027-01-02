/**
 * Enforces React 19's `useSyncExternalStore` snapshot referential-stability contract during
 * Bun SSR (`renderToStaticMarkup`) tests, where React's server dispatcher otherwise evaluates
 * `getServerSnapshot` only once and masks infinite re-render loops caused by unstable selectors.
 */
import { mock } from "bun:test";
import RealReact from "react";

const originalUseSyncExternalStore = RealReact.useSyncExternalStore;

function assertSnapshotStable(
  label: "getSnapshot" | "getServerSnapshot",
  read: () => unknown,
): void {
  const first = read();
  const second = read();
  if (!Object.is(first, second)) {
    throw new Error(
      `Unstable useSyncExternalStore ${label}(): consecutive calls returned different references without intervening state changes (causes React 19 infinite re-render loop).`,
    );
  }
}

const checkedUseSyncExternalStore: typeof RealReact.useSyncExternalStore = (
  subscribe,
  getSnapshot,
  getServerSnapshot,
) => {
  assertSnapshotStable("getSnapshot", getSnapshot);
  if (getServerSnapshot && getServerSnapshot !== getSnapshot) {
    assertSnapshotStable("getServerSnapshot", getServerSnapshot);
  }
  return originalUseSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
};

const patchedReact = {
  ...RealReact,
  useSyncExternalStore: checkedUseSyncExternalStore,
};

mock.module("react", () => ({
  ...patchedReact,
  default: patchedReact,
}));
