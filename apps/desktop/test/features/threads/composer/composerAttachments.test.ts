/**
 * Frontend unit & static-render tests for managed turn attachments:
 * image-before-file sorting, >= 32 KiB oversized paste conversion, concurrency-2 staging,
 * mid-flight cancellation, failure retry, 32-file / 50 MiB guards, provider inline-cap warnings,
 * OS drag-drop & picker parity, AttachmentStrip, ComposerDropOverlay, and UserMessageRow rendering.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  ProviderCapabilities,
  StagedAttachment,
  TurnAttachmentMeta,
} from "@pamu/contracts";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  pickAttachments,
  subscribeDragDrop,
  type WindowDragDropEvent,
} from "@/agent/shell";
import { getDefaultProviderCapabilities } from "@/features/providers/status/providerCapabilitiesModel";
import { AttachmentStrip } from "@/features/threads/composer-attachments/AttachmentStrip";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  toTurnAttachmentMetas,
} from "@/features/threads/composer-attachments/attachmentModel";
import { ComposerDropOverlay } from "@/features/threads/composer-attachments/ComposerDropOverlay";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import { UserMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { MAX_CACHED_THREADS } from "@/lib/utils";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// Waits briefly for async Zustand queue microtasks to settle in tests.
async function flushAsync(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  useComposerAttachmentStore.getState().resetAll();
  resetTestTransports();
});

describe("attachmentModel sorting, thresholds, limits, and provider warnings", () => {
  test("sorts image thumbnails strictly before generic file cards while preserving group order", () => {
    const unsorted = [
      { id: "doc-1", mimeType: "application/pdf", order: 1 },
      { id: "img-1", mimeType: "image/png", order: 2 },
      { id: "txt-1", mimeType: "text/plain", order: 3 },
      { id: "img-2", mimeType: "image/webp", order: 4 },
    ];
    const sorted = sortComposerAttachments(unsorted);
    expect(sorted.map((item) => item.id)).toEqual([
      "img-1",
      "img-2",
      "doc-1",
      "txt-1",
    ]);
  });

  test("triggers auto-attachment conversion at exact 32 KiB UTF-8 threshold (including CJK)", () => {
    const below = "a".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES - 1);
    const exact = "a".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES);
    // Each CJK character is 3 UTF-8 bytes.
    const belowCjk = "汉".repeat(
      Math.floor((OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES - 1) / 3),
    );
    const exactCjk = "汉".repeat(
      Math.ceil(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES / 3),
    );
    expect(shouldConvertPastedTextToAttachment(below)).toBe(false);
    expect(shouldConvertPastedTextToAttachment(belowCjk)).toBe(false);
    expect(shouldConvertPastedTextToAttachment(exact)).toBe(true);
    expect(shouldConvertPastedTextToAttachment(exactCjk)).toBe(true);
  });

  test("enforces exact 32-file and 50 MiB submission guard boundaries", () => {
    const makeReady = (
      id: string,
      sizeBytes: number,
    ): ComposerAttachmentItem => ({
      id,
      stagedId: `pending-${id}`,
      fileName: `${id}.bin`,
      mimeType: "application/octet-stream",
      sizeBytes,
      source: "picker",
      status: "ready",
      error: null,
      thumbnailDataUrl: null,
      retryInput: { kind: "localFile", path: `/${id}.bin`, source: "picker" },
      order: 1,
    });

    // Exact 32 items and exact 50 MiB pass.
    const thirtyTwoExact = Array.from(
      { length: MAX_TURN_ATTACHMENTS },
      (_, i) =>
        makeReady(`f-${i}`, i === 0 ? MAX_TURN_ATTACHMENTS_TOTAL_BYTES : 0),
    );
    expect(evaluateAttachmentSubmissionGuard(thirtyTwoExact).canSubmit).toBe(
      true,
    );

    // 33 items fail count guard.
    const thirtyThree = [...thirtyTwoExact, makeReady("f-33", 10)];
    const thirtyThreeGuard = evaluateAttachmentSubmissionGuard(thirtyThree);
    expect(thirtyThreeGuard.canSubmit).toBe(false);
    expect(thirtyThreeGuard.exceedsCount).toBe(true);

    // 50 MiB + 1 byte fails size guard.
    const overSize = [makeReady("big", MAX_TURN_ATTACHMENTS_TOTAL_BYTES + 1)];
    const sizeGuard = evaluateAttachmentSubmissionGuard(overSize);
    expect(sizeGuard.canSubmit).toBe(false);
    expect(sizeGuard.exceedsSize).toBe(true);
  });

  test("emits proactive provider warnings for caps < 50 MiB and unsupported PDF/image inline modes", () => {
    // Claude: 28 MiB inline cap (< 50 MiB) warns proactively when inlineable attachments are present.
    const claudeCaps = getDefaultProviderCapabilities("claude");
    const claudeSmall = evaluateProviderAttachmentWarnings(
      [{ mimeType: "image/png", sizeBytes: 1024 }],
      claudeCaps,
    );
    expect(claudeSmall.map((w) => w.kind)).toContain("inline_limit_lower");

    const claudeOversized = evaluateProviderAttachmentWarnings(
      [{ mimeType: "application/pdf", sizeBytes: 30 * 1024 * 1024 }],
      claudeCaps,
    );
    expect(claudeOversized.map((w) => w.kind)).toContain(
      "oversized_inline_fallback",
    );

    // Codex: pdfInline = false warns on PDF path fallback.
    const codexCaps = getDefaultProviderCapabilities("codex");
    const codexPdf = evaluateProviderAttachmentWarnings(
      [{ mimeType: "application/pdf", sizeBytes: 4096 }],
      codexCaps,
    );
    expect(codexPdf.map((w) => w.kind)).toContain("pdf_path_fallback");

    // OpenCode & Pi share the single capability baseline table and support inline images (10 MiB / 20 MiB caps).
    expect(getDefaultProviderCapabilities("opencode").imageInline).toBe(true);
    expect(getDefaultProviderCapabilities("pi").imageInline).toBe(true);
    expect(getDefaultProviderCapabilities("pi").hotSwitchPermission).toBe(
      false,
    );

    // Provider without image inline warns on image path fallback.
    const noMediaCaps: ProviderCapabilities = {
      ...codexCaps,
      imageInline: false,
      pdfInline: false,
    };
    const noImage = evaluateProviderAttachmentWarnings(
      [{ mimeType: "image/png", sizeBytes: 1024 }],
      noMediaCaps,
    );
    expect(noImage.map((w) => w.kind)).toContain("image_path_fallback");
  });
});

describe("composerAttachmentStore concurrency, cancellation, retry, paste, and handoff", () => {
  test("limits staging concurrency to 2, cancels in-flight items cleanly, and retries failed items", async () => {
    let activeNow = 0;
    let maxObservedConcurrency = 0;
    let failFirstOnce = true;
    const resolvers: Array<() => void> = [];

    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => {
          activeNow += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          activeNow -= 1;

          if (
            input.kind === "localFile" &&
            input.path.endsWith("flaky.log") &&
            failFirstOnce
          ) {
            failFirstOnce = false;
            throw new Error("模拟读取失败");
          }

          return {
            id: stagingId ?? `pending-${crypto.randomUUID()}`,
            fileName:
              input.kind === "localFile"
                ? (input.path.split(/[\\/]/).pop() ?? "file")
                : "file",
            mimeType:
              input.kind === "localFile" && input.path.endsWith(".png")
                ? "image/png"
                : "text/plain",
            sizeBytes: 2048,
            source: input.source ?? "picker",
            thumbnailDataUrl:
              input.kind === "localFile" && input.path.endsWith(".png")
                ? TINY_PNG_DATA_URL
                : null,
          } satisfies StagedAttachment;
        },
        cancelStagedAttachment: async () => {},
      },
    });

    const store = useComposerAttachmentStore.getState();
    store.enqueueLocalPaths(
      "thread-a",
      ["/tmp/flaky.log", "/tmp/cancel-me.txt", "/tmp/shot.png", "/tmp/b.txt"],
      "picker",
    );

    await flushAsync();
    expect(maxObservedConcurrency).toBe(2);

    // Cancel the 2nd item while it is actively staging.
    const current =
      useComposerAttachmentStore.getState().scopes["thread-a"] ?? [];
    const cancelTarget = current.find(
      (item) => item.fileName === "cancel-me.txt",
    );
    expect(cancelTarget).toBeDefined();
    if (!cancelTarget) throw new Error("expected cancel target");
    useComposerAttachmentStore
      .getState()
      .removeAttachment("thread-a", cancelTarget.id);

    // Release queued resolvers so remaining items complete.
    for (let i = 0; i < 6; i += 1) {
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
      await flushAsync();
    }

    const afterFirstPass =
      useComposerAttachmentStore.getState().scopes["thread-a"] ?? [];
    expect(afterFirstPass.some((i) => i.fileName === "cancel-me.txt")).toBe(
      false,
    );
    const failedItem = afterFirstPass.find((i) => i.fileName === "flaky.log");
    expect(failedItem?.status).toBe("failed");
    expect(failedItem?.error).toContain("模拟读取失败");
    expect(evaluateAttachmentSubmissionGuard(afterFirstPass).canSubmit).toBe(
      false,
    );

    // One-click retry recovers the failed item to ready and unblocks send.
    if (!failedItem) throw new Error("expected failed item");
    useComposerAttachmentStore
      .getState()
      .retryAttachment("thread-a", failedItem.id);
    await flushAsync();
    while (resolvers.length > 0) {
      resolvers.shift()?.();
    }
    await flushAsync();

    const afterRetry =
      useComposerAttachmentStore.getState().scopes["thread-a"] ?? [];
    expect(afterRetry.every((i) => i.status === "ready")).toBe(true);
    expect(evaluateAttachmentSubmissionGuard(afterRetry).canSubmit).toBe(true);
    expect(toTurnAttachmentMetas(afterRetry).length).toBe(3);
  });

  test("converts >= 32 KiB pasted text to .txt attachment, rejects >32 files, and supports Home-to-Thread handoff", async () => {
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => ({
          id: stagingId ?? `pending-${crypto.randomUUID()}`,
          fileName:
            input.kind === "localFile"
              ? (input.path.split(/[\\/]/).pop() ?? "file")
              : (input.fileName ?? "file.txt"),
          mimeType:
            input.kind === "inlineBytes"
              ? (input.mimeType ?? "text/plain")
              : "text/plain",
          sizeBytes: 39_000,
          source: input.source ?? "picker",
          thumbnailDataUrl: null,
        }),
        cancelStagedAttachment: async () => {},
      },
    });

    const bigText = "line-of-logs\n".repeat(3000);
    expect(shouldConvertPastedTextToAttachment(bigText)).toBe(true);

    useComposerAttachmentStore
      .getState()
      .enqueueOversizedText(HOME_ATTACHMENT_SCOPE, bigText);
    await flushAsync();

    const homeItems =
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ?? [];
    expect(homeItems).toHaveLength(1);
    expect(homeItems[0].fileName.endsWith(".txt")).toBe(true);
    expect(homeItems[0].status).toBe("ready");
    expect(homeItems[0].source).toBe("oversized_text");

    // Enqueuing 32 more paths fills up to 32 total and reports count limit exceeded.
    useComposerAttachmentStore.getState().enqueueLocalPaths(
      HOME_ATTACHMENT_SCOPE,
      Array.from(
        { length: MAX_TURN_ATTACHMENTS },
        (_, i) => `/tmp/extra-${i}.txt`,
      ),
      "drop",
    );
    await flushAsync();
    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE]
        ?.length,
    ).toBe(MAX_TURN_ATTACHMENTS);
    expect(
      useComposerAttachmentStore.getState().scopeErrors[HOME_ATTACHMENT_SCOPE],
    ).toBe("attachments.countLimitExceeded");

    // Handoff transfers attachments cleanly from Home to the newly created thread.
    useComposerAttachmentStore
      .getState()
      .handoffScope(HOME_ATTACHMENT_SCOPE, "thread-handoff-1");
    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();
    expect(
      useComposerAttachmentStore.getState().scopes["thread-handoff-1"]?.length,
    ).toBe(MAX_TURN_ATTACHMENTS);
  });

  test("bridges native picker and OS drag-drop events cleanly across shell transport", async () => {
    const dragDropChannel = createEventChannel<WindowDragDropEvent>();
    installTestTransports({
      shell: {
        pickAttachments: async () => ["/tmp/a.png", "/tmp/b.pdf"],
        subscribeDragDrop: dragDropChannel.subscribe,
      },
    });
    const picked = await pickAttachments();
    expect(picked).toEqual(["/tmp/a.png", "/tmp/b.pdf"]);

    const observed: string[] = [];
    const unlisten = await subscribeDragDrop((event) => {
      if (event.type === "drop") observed.push(...event.paths);
    });
    dragDropChannel.emit({
      type: "drop",
      paths: ["/tmp/dropped.md"],
      position: { x: 10, y: 10 },
    });
    unlisten();
    expect(observed).toEqual(["/tmp/dropped.md"]);
  });

  test("bounds activeStagingByScope to 0 on completion and prunes evicted scopeErrors past LRU cap", async () => {
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => ({
          id: stagingId ?? `pending-${crypto.randomUUID()}`,
          fileName:
            input.kind === "localFile"
              ? (input.path.split(/[\\/]/).pop() ?? "file")
              : (input.fileName ?? "file.txt"),
          mimeType: "text/plain",
          sizeBytes: 128,
          source: input.source ?? "picker",
          thumbnailDataUrl: null,
        }),
        cancelStagedAttachment: async () => {},
      },
    });
    const store = useComposerAttachmentStore.getState();

    // Stage across MAX_CACHED_THREADS + 6 distinct scopes with an error attached to every scope.
    const totalScopes = MAX_CACHED_THREADS + 6;
    for (let i = 0; i < totalScopes; i += 1) {
      const scope = `bounded-scope-${i}`;
      store.enqueueLocalPaths(scope, [`/tmp/file-${i}.txt`], "picker");
      store.setScopeError(scope, "attachments.pickFailed");
    }
    await flushAsync(40);

    // Every retained scope must have settled cleanly with zero remaining in-flight staging items.
    const state = useComposerAttachmentStore.getState();
    const pendingItems = Object.values(state.scopes)
      .flat()
      .filter((item) => item.status === "staging" || item.status === "queued");
    expect(pendingItems).toHaveLength(0);

    // Evicted scopes must also be pruned from scopeErrors so both maps stay <= MAX_CACHED_THREADS.
    expect(Object.keys(state.scopes).length).toBeLessThanOrEqual(
      MAX_CACHED_THREADS,
    );
    expect(Object.keys(state.scopeErrors).length).toBeLessThanOrEqual(
      MAX_CACHED_THREADS,
    );
    expect(state.scopes["bounded-scope-0"]).toBeUndefined();
    expect(state.scopeErrors["bounded-scope-0"]).toBeUndefined();
  });

  test("pumps queued items and rebinds in-flight staging callbacks to toScope on handoffScope", async () => {
    const resolvers: Array<() => void> = [];
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return {
            id: stagingId ?? `pending-${crypto.randomUUID()}`,
            fileName:
              input.kind === "localFile"
                ? (input.path.split(/[\\/]/).pop() ?? "file")
                : "file.txt",
            mimeType: "text/plain",
            sizeBytes: 256,
            source: input.source ?? "picker",
            thumbnailDataUrl: null,
          };
        },
        cancelStagedAttachment: async () => {},
      },
    });

    const store = useComposerAttachmentStore.getState();
    store.enqueueLocalPaths(
      HOME_ATTACHMENT_SCOPE,
      ["/tmp/a.txt", "/tmp/b.txt", "/tmp/c.txt"],
      "picker",
    );
    await flushAsync();
    expect(resolvers).toHaveLength(2);

    store.handoffScope(HOME_ATTACHMENT_SCOPE, "thread-live-handoff");
    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();
    expect(
      useComposerAttachmentStore.getState().scopes["thread-live-handoff"]
        ?.length,
    ).toBe(3);

    for (let i = 0; i < 6; i += 1) {
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
      await flushAsync();
    }

    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();
    const moved =
      useComposerAttachmentStore.getState().scopes["thread-live-handoff"] ?? [];
    expect(moved).toHaveLength(3);
    expect(moved.every((item) => item.status === "ready")).toBe(true);
    expect(
      Object.values(useComposerAttachmentStore.getState().scopes)
        .flat()
        .filter(
          (item) => item.status === "staging" || item.status === "queued",
        ),
    ).toHaveLength(0);
  });

  test("removes an in-flight handed-off item cleanly, frees slot to pump queued items, and clears fromScope error", async () => {
    const resolvers: Array<() => void> = [];
    const cancelledIds: string[] = [];
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return {
            id: stagingId ?? `pending-${crypto.randomUUID()}`,
            fileName:
              input.kind === "localFile"
                ? (input.path.split(/[\\/]/).pop() ?? "file")
                : "file.txt",
            mimeType: "text/plain",
            sizeBytes: 256,
            source: input.source ?? "picker",
            thumbnailDataUrl: null,
          };
        },
        cancelStagedAttachment: async (stagedId) => {
          cancelledIds.push(stagedId);
        },
      },
    });

    const store = useComposerAttachmentStore.getState();
    store.enqueueLocalPaths(
      HOME_ATTACHMENT_SCOPE,
      ["/tmp/a.txt", "/tmp/b.txt", "/tmp/c.txt", "/tmp/d.txt"],
      "picker",
    );
    store.setScopeError(
      HOME_ATTACHMENT_SCOPE,
      "attachments.countLimitExceeded",
    );
    await flushAsync();
    expect(resolvers).toHaveLength(2);

    store.handoffScope(HOME_ATTACHMENT_SCOPE, "thread-remove-after-handoff");
    expect(
      useComposerAttachmentStore.getState().scopeErrors[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();

    const handedOff =
      useComposerAttachmentStore.getState().scopes[
        "thread-remove-after-handoff"
      ] ?? [];
    const activeFirst = handedOff.find((item) => item.status === "staging");
    expect(activeFirst).toBeDefined();
    if (!activeFirst) throw new Error("Expected active staging item");

    // Removing one actively staging item frees its slot so queued #3 starts immediately.
    store.removeAttachment("thread-remove-after-handoff", activeFirst.id);
    await flushAsync();
    expect(resolvers).toHaveLength(3);

    // Clearing the remaining scope frees all active slots so newly enqueued items start immediately.
    store.clearScope("thread-remove-after-handoff", { cancelRemote: true });
    store.enqueueLocalPaths(
      "thread-remove-after-handoff",
      ["/tmp/fresh.txt"],
      "picker",
    );
    await flushAsync();
    expect(resolvers).toHaveLength(4);

    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await flushAsync();
    }

    const finalItems =
      useComposerAttachmentStore.getState().scopes[
        "thread-remove-after-handoff"
      ] ?? [];
    expect(finalItems).toHaveLength(1);
    expect(finalItems[0]?.fileName).toBe("fresh.txt");
    expect(finalItems[0]?.status).toBe("ready");
    expect(cancelledIds.length).toBeGreaterThanOrEqual(1);
    expect(
      Object.values(useComposerAttachmentStore.getState().scopes)
        .flat()
        .filter(
          (item) => item.status === "staging" || item.status === "queued",
        ),
    ).toHaveLength(0);
  });

  test("cancels staged backend temp files when LRU eviction drops oldest attachment scopes", async () => {
    const cancelledIds: string[] = [];
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => ({
          id: stagingId ?? `pending-${crypto.randomUUID()}`,
          fileName:
            input.kind === "localFile"
              ? (input.path.split(/[\\/]/).pop() ?? "file")
              : "file.txt",
          mimeType: "text/plain",
          sizeBytes: 128,
          source: input.source ?? "picker",
          thumbnailDataUrl: null,
        }),
        cancelStagedAttachment: async (stagedId) => {
          cancelledIds.push(stagedId);
        },
      },
    });

    const store = useComposerAttachmentStore.getState();
    const totalScopes = MAX_CACHED_THREADS + 2;
    for (let i = 0; i < totalScopes; i += 1) {
      store.enqueueLocalPaths(
        `evict-scope-${i}`,
        [`/tmp/doc-${i}.txt`],
        "picker",
      );
      await flushAsync(5);
    }
    await flushAsync(20);

    expect(cancelledIds.length).toBeGreaterThanOrEqual(2);
  });

  test("prunes protectedStagedIdsByScope on LRU eviction and migrates protection across handoffScope", async () => {
    const cancelledIds: string[] = [];
    installTestTransports({
      agent: {
        cancelStagedAttachment: async (stagedId) => {
          cancelledIds.push(stagedId);
        },
      },
    });

    const store = useComposerAttachmentStore.getState();
    const makeReady = (
      id: string,
      stagedId: string,
    ): ComposerAttachmentItem => ({
      id,
      stagedId,
      fileName: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 64,
      source: "picker",
      status: "ready",
      error: null,
      thumbnailDataUrl: null,
      retryInput: {
        kind: "localFile",
        path: `/tmp/${id}.txt`,
        source: "picker",
      },
      order: 1,
    });

    // 1. Protect staged IDs on scope-0, then hand off to scope-moved: removal there keeps disk file protected.
    store.replaceScopeItems("prot-from", [makeReady("item-h", "staged-h")], {
      protectExistingStagedIds: true,
    });
    store.handoffScope("prot-from", "prot-to");
    store.removeAttachment("prot-to", "item-h");
    await flushAsync();
    expect(cancelledIds).not.toContain("staged-h");

    // 2. Protect scope-evict, overflow LRU past MAX_CACHED_THREADS, then re-add same stagedId -> no longer protected.
    store.replaceScopeItems(
      "prot-evict",
      [makeReady("item-e", "staged-evict")],
      { protectExistingStagedIds: true },
    );
    for (let i = 0; i <= MAX_CACHED_THREADS; i += 1) {
      store.replaceScopeItems(`filler-${i}`, [
        makeReady(`f-${i}`, `staged-f-${i}`),
      ]);
    }
    await flushAsync();
    cancelledIds.length = 0;

    store.replaceScopeItems("prot-evict", [
      makeReady("item-e2", "staged-evict"),
    ]);
    store.removeAttachment("prot-evict", "item-e2");
    await flushAsync();
    expect(cancelledIds).toContain("staged-evict");
  });
});

describe("AttachmentStrip, ComposerDropOverlay, and UserMessageRow rendering", () => {
  test("renders 48x48 image thumbnails before generic files, retry affordance on failure, and provider warnings", () => {
    const items: ComposerAttachmentItem[] = sortComposerAttachments([
      {
        id: "file-1",
        stagedId: "pending-file-1",
        fileName: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12_288,
        source: "picker",
        status: "failed",
        error: "File unreadable",
        thumbnailDataUrl: null,
        retryInput: { kind: "localFile", path: "/spec.pdf", source: "picker" },
        order: 1,
      },
      {
        id: "img-1",
        stagedId: "pending-img-1",
        fileName: "preview.png",
        mimeType: "image/png",
        sizeBytes: 4096,
        source: "paste",
        status: "ready",
        error: null,
        thumbnailDataUrl: TINY_PNG_DATA_URL,
        retryInput: {
          kind: "inlineBytes",
          fileName: "preview.png",
          mimeType: "image/png",
          dataBase64: "AA==",
          source: "paste",
        },
        order: 2,
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(AttachmentStrip, {
        items,
        scopeError: null,
        providerWarnings: [{ kind: "pdf_path_fallback" }],
        providerLabel: "Codex",
        onRemove: () => {},
        onRetry: () => {},
        onDismissError: () => {},
      }),
    );

    const imgIdx = html.indexOf('data-testid="attachment-item-img-1"');
    const fileIdx = html.indexOf('data-testid="attachment-item-file-1"');
    expect(imgIdx).toBeGreaterThan(-1);
    expect(fileIdx).toBeGreaterThan(imgIdx);
    expect(html).toContain('data-testid="attachment-retry-file-1"');
    expect(html).toContain('data-testid="attachment-remove-img-1"');
    expect(html).toContain("File unreadable");
    expect(html).toContain(
      'data-testid="attachment-provider-warning-pdf_path_fallback"',
    );

    const overlayHtml = renderToStaticMarkup(
      createElement(ComposerDropOverlay, { visible: true }),
    );
    expect(overlayHtml).toContain('data-testid="composer-drop-overlay"');
  });

  test("renders lightweight image thumbnail and file chips inside sent UserMessageRow bubbles", () => {
    const attachments: TurnAttachmentMeta[] = [
      {
        id: "att-file-1",
        fileName: "crash.log",
        mimeType: "text/plain",
        sizeBytes: 2048,
        source: "oversized_text",
        delivery: "path_reference",
        claimedPath: "/data/attachments/t1/att-file-1.txt",
        thumbnailDataUrl: null,
      },
      {
        id: "att-img-1",
        fileName: "screen.png",
        mimeType: "image/png",
        sizeBytes: 1024,
        source: "paste",
        delivery: "inline_image",
        claimedPath: "/data/attachments/t1/att-img-1.png",
        thumbnailDataUrl: TINY_PNG_DATA_URL,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(UserMessageRow, {
        threadId: "t1",
        text: "Please inspect these",
        attachments,
        matches: [],
        activeMatchIndex: -1,
      }),
    );

    expect(html).toContain('data-testid="turn-attachments-list"');
    const imgIdx = html.indexOf('data-testid="turn-attachment-att-img-1"');
    const fileIdx = html.indexOf('data-testid="turn-attachment-att-file-1"');
    expect(imgIdx).toBeGreaterThan(-1);
    expect(fileIdx).toBeGreaterThan(imgIdx);
    expect(html).toContain("crash.log");
    expect(html).toContain("Please inspect these");
  });

  test("expands ready oversized_text attachments within 128 KiB back into text and rejects larger payloads", async () => {
    const { expandOversizedTextAttachmentInScope } = await import(
      "@/features/threads/composer-attachments/useComposerAttachments"
    );
    const { MAX_INLINE_EXPAND_TEXT_BYTES } = await import("@pamu/contracts");
    const inserted: string[] = [];
    const removed: string[] = [];
    const editorRef = {
      current: {
        insertText: (text: string) => inserted.push(text),
      },
    } as never;
    const scopeKey = "t-expand";
    const smallText = "x".repeat(128);
    const tooLargeText = "y".repeat(MAX_INLINE_EXPAND_TEXT_BYTES + 1);
    useComposerAttachmentStore.getState().replaceScopeItems(scopeKey, [
      {
        id: "ov-small",
        stagedId: "st-small",
        fileName: "paste-small.txt",
        mimeType: "text/plain",
        sizeBytes: smallText.length,
        source: "oversized_text",
        status: "ready",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "text",
          text: smallText,
          fileName: "paste-small.txt",
          source: "oversized_text",
        },
        order: 1,
      },
      {
        id: "ov-large",
        stagedId: "st-large",
        fileName: "paste-large.txt",
        mimeType: "text/plain",
        sizeBytes: tooLargeText.length,
        source: "oversized_text",
        status: "ready",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "text",
          text: tooLargeText,
          fileName: "paste-large.txt",
          source: "oversized_text",
        },
        order: 2,
      },
    ]);

    expandOversizedTextAttachmentInScope(
      scopeKey,
      "ov-large",
      editorRef,
      (_scope, id) => removed.push(id),
    );
    expect(inserted).toEqual([]);
    expect(removed).toEqual([]);

    expandOversizedTextAttachmentInScope(
      scopeKey,
      "ov-small",
      editorRef,
      (_scope, id) => removed.push(id),
    );
    expect(inserted).toEqual([smallText]);
    expect(removed).toEqual(["ov-small"]);
  });
});
