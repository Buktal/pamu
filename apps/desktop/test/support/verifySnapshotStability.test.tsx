/**
 * Verifies that `verifySnapshotStability` preload catches unstable `useSyncExternalStore`
 * and Zustand selectors during `renderToStaticMarkup` tests regardless of how the fresh
 * reference is allocated (literal, `Object.values`, or helper function), while allowing
 * stable slices and `useShallow(...)`.
 */
import { describe, expect, test } from "bun:test";
import { useSyncExternalStore } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

interface SampleState {
  items: Record<string, string>;
  count: number;
}

const useSampleStore = create<SampleState>(() => ({
  items: { a: "alpha", b: "beta" },
  count: 1,
}));

const noopSubscribe = () => () => {};

function unstableHelper(state: SampleState): string[] {
  return [state.items.a ?? "", String(state.count)];
}

function ObjectValuesComponent() {
  const values = useSampleStore((s) => Object.values(s.items));
  return <span>{values.join(",")}</span>;
}

function ObjectLiteralComponent() {
  const pair = useSampleStore((s) => ({ count: s.count }));
  return <span>{pair.count}</span>;
}

function HelperSelectorComponent() {
  const derived = useSampleStore(unstableHelper);
  return <span>{derived.join(",")}</span>;
}

function DirectHookComponent() {
  const value = useSyncExternalStore(
    noopSubscribe,
    () => ({ fresh: true }),
    () => ({ fresh: true }),
  );
  return <span>{String(value.fresh)}</span>;
}

function StableSliceComponent() {
  const items = useSampleStore((s) => s.items);
  return <span>{Object.values(items).join(",")}</span>;
}

function ShallowComponent() {
  const pair = useSampleStore(
    useShallow((s) => ({ count: s.count, a: s.items.a })),
  );
  return <span>{`${pair.count}:${pair.a}`}</span>;
}

describe("verifySnapshotStability preload", () => {
  test("throws on unstable Zustand selectors (Object.values, object literal, helper function)", () => {
    expect(() => renderToStaticMarkup(<ObjectValuesComponent />)).toThrow(
      /Unstable useSyncExternalStore/,
    );
    expect(() => renderToStaticMarkup(<ObjectLiteralComponent />)).toThrow(
      /Unstable useSyncExternalStore/,
    );
    expect(() => renderToStaticMarkup(<HelperSelectorComponent />)).toThrow(
      /Unstable useSyncExternalStore/,
    );
  });

  test("throws on unstable direct useSyncExternalStore snapshot", () => {
    expect(() => renderToStaticMarkup(<DirectHookComponent />)).toThrow(
      /Unstable useSyncExternalStore/,
    );
  });

  test("allows stable slices and useShallow selectors", () => {
    expect(renderToStaticMarkup(<StableSliceComponent />)).toContain(
      "alpha,beta",
    );
    expect(renderToStaticMarkup(<ShallowComponent />)).toContain("1:alpha");
  });
});
