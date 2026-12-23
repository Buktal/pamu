/**
 * Unit tests for `useDialogStore` and unified blocking-modal scope tracking (`isBlockingModalOpen`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { isBlockingModalOpen, useDialogStore } from "@/state";

afterEach(() => {
  useDialogStore.setState(useDialogStore.getInitialState(), true);
});

describe("useDialogStore and isBlockingModalOpen", () => {
  test("tracks shell dialog flags, component modal scopes, and declarative feature modal scopes uniformly", () => {
    expect(isBlockingModalOpen()).toBe(false);

    // 1. Shell dialog flags.
    useDialogStore.getState().setCommandPaletteOpen(true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setCommandPaletteOpen(false);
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

    // 3. Declarative idempotent feature modal scopes via setModalScope.
    useDialogStore.getState().setModalScope("feature-dialog", true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setModalScope("feature-dialog", true);
    expect(isBlockingModalOpen()).toBe(true);
    useDialogStore.getState().setModalScope("feature-dialog", false);
    expect(isBlockingModalOpen()).toBe(false);
  });
});
