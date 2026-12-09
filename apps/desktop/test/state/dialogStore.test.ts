/**
 * Unit tests for `useDialogStore` and unified blocking-modal scope tracking (`isBlockingModalOpen`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  isBlockingModalOpen,
  registerModalPredicate,
  useDialogStore,
} from "@/state";

afterEach(() => {
  useDialogStore.getState().reset();
});

describe("useDialogStore and isBlockingModalOpen", () => {
  test("tracks shell dialog flags, component modal scopes, and external store predicates uniformly", () => {
    expect(isBlockingModalOpen()).toBe(false);

    // 1. Shell dialog flags.
    useDialogStore.getState().setSearchDialogOpen(true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setSearchDialogOpen(false);
    expect(isBlockingModalOpen()).toBe(false);

    useDialogStore.getState().setAboutOpen(true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setAboutOpen(false);

    useDialogStore.getState().setDiagnosticBundleOpen(true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setDiagnosticBundleOpen(false);
    expect(isBlockingModalOpen()).toBe(false);

    // 2. Concurrent component modal scopes remain blocking until all leave.
    useDialogStore.getState().enterModalScope("modal-a");
    useDialogStore.getState().enterModalScope("modal-b");
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().leaveModalScope("modal-a");
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().leaveModalScope("modal-b");
    expect(isBlockingModalOpen()).toBe(false);

    // 3. External store modal predicates with safe disposer identity checking.
    let externalOpen = false;
    const disposeFirst = registerModalPredicate(
      "ext-modal",
      () => externalOpen,
    );
    expect(isBlockingModalOpen()).toBe(false);
    externalOpen = true;
    expect(isBlockingModalOpen()).toBe(true);

    // Replacing the same predicate ID prevents the stale first disposer from removing the replacement.
    let replacementOpen = true;
    const disposeReplacement = registerModalPredicate(
      "ext-modal",
      () => replacementOpen,
    );
    disposeFirst();
    expect(isBlockingModalOpen()).toBe(true);
    replacementOpen = false;
    expect(isBlockingModalOpen()).toBe(false);
    disposeReplacement();
  });
});
