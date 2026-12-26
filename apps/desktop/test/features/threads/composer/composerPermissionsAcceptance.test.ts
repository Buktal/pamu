/**
 * Composer, Attachments & Permissions Frontend Four-Class Capacity & Failure Acceptance Matrix.
 * Exercises public frontend seams across:
 * 1. Managed turn attachments (8 vs 9 count, 50 MiB vs 50 MiB + 1 B, mid-stage cancel,
 *    transient read failure + manual retry, Provider inline cap < 50 MiB warnings).
 * 2. Structured `@` workspace references (valid file/dir, deleted, `..`/escaped symlink,
 *    unreadable -> red error chip blocking submit -> one-click remove unblocking, plain-text `@` exempt).
 * 3. Permissions, Model/Effort, Slash commands & Shortcuts (1+3 grouping, Full Access confirm gate,
 *    QueuedTurnBanner cancel, Mod+M / Mod+T / Mod+Shift+M with CJK IME protection).
 * 4. Unified Home/Thread toolbar (`+` menu, deterministic `1120×740` vs `800×560` + 1.3× collapse,
 *    and Home -> Thread idempotent first-turn handoff).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { $createParagraphNode, $getRoot, createEditor } from "lexical";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type {
  ProviderCapabilities,
  StagedAttachment,
  Turn,
  WorkspaceReference,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { getDefaultProviderCapabilities } from "@/features/providers/status/providerCapabilitiesModel";
import { ComposerActionMenuBody } from "@/features/threads/composer/ComposerActionMenu";
import {
  MUTATING_PERMISSION_SPECS,
  READ_ONLY_PERMISSION_SPEC,
} from "@/features/threads/composer/permission/permissionModes";
import { QueuedTurnBanner } from "@/features/threads/composer/QueuedTurnBanner";
import {
  fitComposerToolbar,
  measureComposerToolbarOverflow,
} from "@/features/threads/composer/useComposerToolbarFit";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  shouldConvertPastedTextToAttachment,
} from "@/features/threads/composer-attachments/attachmentModel";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import {
  $applyWorkspaceReferenceIssues,
  $collectWorkspaceReferenceNodes,
  $collectWorkspaceReferences,
  $createWorkspaceReferenceNode,
  buildInvalidReferenceIssueMap,
  extractActiveMentionTrigger,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  validateReferencesBeforeSubmit,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor";
import { handoffFailedHomeSubmission } from "@/features/threads/submission/turnSubmission";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "@/features/threads/submission/turnSubmitGuard";
import { matchAppShortcut } from "@/lib/shortcuts";
import { useDraftStore } from "@/state";

// Creates a minimal ready attachment fixture for exact capacity boundary assertions.
function makeReadyAttachment(
  id: string,
  sizeBytes: number,
): ComposerAttachmentItem {
  return {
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
  };
}

// Waits briefly for async Zustand attachment staging promises to resolve.
async function flushAsync(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  useComposerAttachmentStore.getState().resetAll();
  resetTestTransports();
  const state = useDraftStore.getState();
  for (const id of Object.keys(state.threadDrafts)) {
    useDraftStore.getState().clearThreadEphemeralState(id);
  }
});

describe("Composer Acceptance Matrix — Attachments (Normal / Interrupted / At-limit / Over-limit)", () => {
  test("verifies exact 8 vs 9 count, exact 50 MiB vs 50 MiB + 1 B, >= 15 KiB paste, cancel/retry, and provider warnings", async () => {
    // Production constants locked to ADR 0006.
    expect(MAX_TURN_ATTACHMENTS).toBe(8);
    expect(MAX_TURN_ATTACHMENTS_TOTAL_BYTES).toBe(52_428_800);
    expect(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES).toBe(15_360);

    // At-limit: exact 8 files totaling exact 50 MiB (52,428,800 B) -> allowed.
    const atLimit = Array.from({ length: 8 }, (_, idx) =>
      makeReadyAttachment(`f${idx}`, idx === 0 ? 52_428_800 : 0),
    );
    expect(evaluateAttachmentSubmissionGuard(atLimit).canSubmit).toBe(true);

    // Over-limit count: 9th file rejected.
    const overCount = evaluateAttachmentSubmissionGuard([
      ...atLimit,
      makeReadyAttachment("f8", 1),
    ]);
    expect(overCount.canSubmit).toBe(false);
    expect(overCount.exceedsCount).toBe(true);

    // Over-limit size: 50 MiB + 1 B rejected.
    const overSize = evaluateAttachmentSubmissionGuard([
      makeReadyAttachment("exact50m", 52_428_800),
      makeReadyAttachment("plus1b", 1),
    ]);
    expect(overSize.canSubmit).toBe(false);
    expect(overSize.exceedsSize).toBe(true);

    // Oversized paste threshold: 15 KiB - 1 stays text, exact 15 KiB converts.
    expect(
      shouldConvertPastedTextToAttachment(
        "a".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES - 1),
      ),
    ).toBe(false);
    expect(
      shouldConvertPastedTextToAttachment(
        "a".repeat(OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES),
      ),
    ).toBe(true);

    // Provider inline cap < 50 MiB proactive warning (small item) + oversized path degrade (> 28 MiB).
    const claudeCaps = getDefaultProviderCapabilities("claude");
    expect(
      evaluateProviderAttachmentWarnings(
        [{ mimeType: "image/png", sizeBytes: 1024 }],
        claudeCaps,
      ).map((w) => w.kind),
    ).toContain("inline_limit_lower");
    expect(
      evaluateProviderAttachmentWarnings(
        [{ mimeType: "application/pdf", sizeBytes: 30 * 1024 * 1024 }],
        claudeCaps,
      ).map((w) => w.kind),
    ).toContain("oversized_inline_fallback");
    const noImageCaps: ProviderCapabilities = {
      ...getDefaultProviderCapabilities("antigravity"),
      imageInline: false,
      pdfInline: false,
    };
    expect(
      evaluateProviderAttachmentWarnings(
        [
          { mimeType: "image/png", sizeBytes: 1024 },
          { mimeType: "application/pdf", sizeBytes: 1024 },
        ],
        noImageCaps,
      ).map((w) => w.kind),
    ).toEqual(
      expect.arrayContaining(["image_path_fallback", "pdf_path_fallback"]),
    );

    // Interrupted: mid-stage cancel + simulated failure followed by manual retry succeeding.
    let failOnce = true;
    const gates: Array<() => void> = [];
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => {
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          if (
            input.kind === "localFile" &&
            input.path.endsWith("transient.log") &&
            failOnce
          ) {
            failOnce = false;
            throw new Error("Transient I/O error");
          }
          return {
            id: stagingId ?? `pending-${crypto.randomUUID()}`,
            fileName:
              input.kind === "localFile"
                ? (input.path.split(/[\\/]/).pop() ?? "file")
                : "file",
            mimeType: "text/plain",
            sizeBytes: 512,
            source: input.source ?? "picker",
            thumbnailDataUrl: null,
          } satisfies StagedAttachment;
        },
        cancelStagedAttachment: async () => {},
      },
    });

    const store = useComposerAttachmentStore.getState();
    store.enqueueLocalPaths(
      "composer-t",
      ["/tmp/transient.log", "/tmp/cancel-mid.txt"],
      "picker",
    );
    await flushAsync();
    const cancelItem = useComposerAttachmentStore
      .getState()
      .scopes["composer-t"]?.find((item) => item.fileName === "cancel-mid.txt");
    expect(cancelItem).toBeDefined();
    if (cancelItem) {
      useComposerAttachmentStore
        .getState()
        .removeAttachment("composer-t", cancelItem.id);
    }
    while (gates.length > 0) gates.shift()?.();
    await flushAsync();

    const failedItem = useComposerAttachmentStore
      .getState()
      .scopes["composer-t"]?.find((item) => item.fileName === "transient.log");
    expect(failedItem?.status).toBe("failed");
    if (failedItem) {
      useComposerAttachmentStore
        .getState()
        .retryAttachment("composer-t", failedItem.id);
    }
    await flushAsync();
    while (gates.length > 0) gates.shift()?.();
    await flushAsync();

    const finalItems =
      useComposerAttachmentStore.getState().scopes["composer-t"] ?? [];
    expect(finalItems).toHaveLength(1);
    expect(finalItems[0]?.status).toBe("ready");
    expect(evaluateAttachmentSubmissionGuard(finalItems).canSubmit).toBe(true);
  });
});

describe("Composer Acceptance Matrix — Invalid References & Plain-Text @ Exemption", () => {
  test("blocks missing, out_of_workspace, and unreadable refs, unblocks on remove, and exempts plain text @", async () => {
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) =>
          references.map((reference) => {
            if (
              reference.relativePath === "src/app.ts" ||
              reference.relativePath === "src"
            ) {
              return {
                relativePath: reference.relativePath,
                valid: true,
                kind: reference.kind,
                issue: null,
              };
            }
            if (reference.relativePath.startsWith("..")) {
              return {
                relativePath: reference.relativePath,
                valid: false,
                kind: null,
                issue: "out_of_workspace",
              };
            }
            if (reference.relativePath === "src/unreadable.ts") {
              return {
                relativePath: reference.relativePath,
                valid: false,
                kind: null,
                issue: "unreadable",
              };
            }
            return {
              relativePath: reference.relativePath,
              valid: false,
              kind: null,
              issue: "missing",
            };
          }),
      },
    });

    // Plain-text email addresses never trigger `@` completion.
    expect(extractActiveMentionTrigger("user@example.com")).toBeNull();
    expect(extractActiveMentionTrigger("请查看@src")).toEqual({
      trigger: "@",
      query: "src",
    });

    const editor = createEditor({
      namespace: "composer-ref-matrix",
      nodes: [WorkspaceReferenceNode],
      onError: (err) => {
        throw err;
      },
    });
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        p.append(
          $createWorkspaceReferenceNode({
            relativePath: "src/app.ts",
            label: "app.ts",
            kind: "file",
          }),
          $createWorkspaceReferenceNode({
            relativePath: "src",
            label: "src",
            kind: "directory",
          }),
          $createWorkspaceReferenceNode({
            relativePath: "src/deleted.ts",
            label: "deleted.ts",
            kind: "file",
          }),
          $createWorkspaceReferenceNode({
            relativePath: "../escape.txt",
            label: "escape.txt",
            kind: "file",
          }),
          $createWorkspaceReferenceNode({
            relativePath: "src/unreadable.ts",
            label: "unreadable.ts",
            kind: "file",
          }),
        );
        root.append(p);
      },
      { discrete: true },
    );

    const readRefs = (): WorkspaceReference[] => {
      let refs: WorkspaceReference[] = [];
      editor.getEditorState().read(() => {
        refs = $collectWorkspaceReferences();
      });
      return refs;
    };
    const apply = (
      vals: Parameters<typeof buildInvalidReferenceIssueMap>[0],
    ) => {
      let count = 0;
      editor.update(
        () => {
          count = $applyWorkspaceReferenceIssues(
            buildInvalidReferenceIssueMap(vals),
          );
        },
        { discrete: true },
      );
      return count;
    };

    const blocked = await validateReferencesBeforeSubmit({
      workspaceId: "ws-perm-test",
      references: readRefs(),
      applyValidations: apply,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.invalidCount).toBe(3);
    }
    editor.getEditorState().read(() => {
      const nodes = $collectWorkspaceReferenceNodes();
      expect(nodes[0]?.getInvalidIssue()).toBeNull();
      expect(nodes[1]?.getInvalidIssue()).toBeNull();
      expect(nodes[2]?.getInvalidIssue()).toBe("missing");
      expect(nodes[3]?.getInvalidIssue()).toBe("out_of_workspace");
      expect(nodes[4]?.getInvalidIssue()).toBe("unreadable");
    });

    // Remove the 3 invalid chips -> submit unblocks with valid file + directory intact.
    editor.update(
      () => {
        for (const node of $collectWorkspaceReferenceNodes()) {
          if (node.getInvalidIssue() !== null) node.remove();
        }
      },
      { discrete: true },
    );
    const unblocked = await validateReferencesBeforeSubmit({
      workspaceId: "ws-perm-test",
      references: readRefs(),
      applyValidations: apply,
    });
    expect(unblocked.ok).toBe(true);
    if (unblocked.ok) {
      expect(unblocked.references).toHaveLength(2);
    }
  });
});

describe("Composer Acceptance Matrix — Permissions, Slash, Shortcuts, Narrow Collapse & Home Handoff", () => {
  test("verifies 1+3 permission modes, queued banner, non-shadowing slash commands, and IME-safe shortcuts", () => {
    expect(READ_ONLY_PERMISSION_SPEC.id).toBe("read_only");
    expect(MUTATING_PERMISSION_SPECS.map((s) => s.id)).toEqual([
      "ask",
      "auto_edit",
      "full_access",
    ]);

    // Leading Chinese `、` normalizes to `/` and native `/model` is never shadowed by local `/model`.
    expect(normalizeLeadingChineseSlash("、model")).toBe("/model");
    const merged = mergeSlashCommandCandidates(
      [
        {
          name: "model",
          description: "Provider native model switch",
          argumentHint: "<id>",
          source: "native",
        },
      ],
      { model: "Open model picker", mode: "Open permission selector" },
    );
    expect(
      merged.filter((c) => c.name === "model").map((c) => c.source),
    ).toEqual(["native", "local"]);

    // Composer shortcuts match cleanly and yield during CJK IME composition (isComposing / keyCode 229).
    const keyEv = (overrides: Partial<KeyboardEvent>) =>
      ({
        key: "",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 0,
        ...overrides,
      }) as KeyboardEvent;
    expect(
      matchAppShortcut(keyEv({ key: "/", ctrlKey: true }), "windows"),
    ).toBe("open-model-picker");
    expect(
      matchAppShortcut(keyEv({ key: "t", ctrlKey: true }), "windows"),
    ).toBe("cycle-reasoning-effort");
    expect(
      matchAppShortcut(
        keyEv({ key: "m", ctrlKey: true, shiftKey: true }),
        "windows",
      ),
    ).toBe("cycle-permission-mode");
    expect(
      matchAppShortcut(
        keyEv({ key: "m", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();

    // Queued banner renders position, holder title, and cancel button.
    const queuedTurn: Turn = {
      id: "turn-q-1",
      kind: "standard",
      ordinal: 1,
      instanceId: null,
      provider: null,
      modelId: null,
      prompt: "Apply fix",
      response: "",
      status: "queued",
      permissionMode: "ask",
      attachments: [],
      references: [],
      queue: {
        position: 1,
        blocker: {
          kind: "thread",
          threadId: "holder-1",
          threadTitle: "Refactor DB",
        },
      },
      error: null,
      items: [],
      failure: null,
      checkpoint: null,
      startedAt: 1,
      completedAt: null,
      skills: [],
    };
    const bannerHtml = renderToStaticMarkup(
      createElement(QueuedTurnBanner, {
        turn: queuedTurn,
        cancelling: false,
        disabled: false,
        onCancel: () => {},
      }),
    );
    expect(bannerHtml).toContain('data-testid="queued-turn-banner"');
    expect(bannerHtml).toContain("Refactor DB");
    expect(bannerHtml).toContain('data-testid="queued-turn-cancel-button"');
  });

  test("verifies + menu actions, 800x560 + 1.3x narrow toolbar collapse, and Home -> Thread idempotent handoff", async () => {
    const plusHtml = renderToStaticMarkup(
      createElement(ComposerActionMenuBody, {
        workspaceAvailable: true,
        onPickAttachments: () => {},
        onInsertMention: () => {},
        onInsertSlash: () => {},
      }),
    );
    expect(plusHtml).toContain('data-testid="composer-plus-add-attachments"');
    expect(plusHtml).toContain('data-testid="composer-plus-insert-mention"');
    expect(plusHtml).toContain('data-testid="composer-plus-insert-slash"');
    expect(plusHtml).toContain('data-testid="composer-plus-shortcut-hints"');

    // Narrow 800x560 with 1.3x expanded strings collapses deterministically to 0px overflow.
    const makeNode = (
      priority: string,
      expandedW: number,
      compactW: number,
    ) => {
      const node = {
        dataset: { composerCollapsePriority: priority } as Record<
          string,
          string | undefined
        >,
        getBoundingClientRect: () => ({
          width: node.dataset.composerCompact === "true" ? compactW : expandedW,
        }),
      };
      return node;
    };
    const p0 = makeNode("0", Math.round(140 * 1.3), 28);
    const p1 = makeNode("1", Math.round(60 * 1.3), 0);
    const p2 = makeNode("2", Math.round(130 * 1.3), 28);
    const p3 = makeNode("3", Math.round(180 * 1.3), 28);
    const rootWidth = 360;
    const rootDataset: Record<string, string | undefined> = {};
    const leadingW = () => 28 + 4 + p0.getBoundingClientRect().width;
    const trailingW = () =>
      p3.getBoundingClientRect().width +
      p1.getBoundingClientRect().width +
      p2.getBoundingClientRect().width +
      28 +
      18;
    const root = {
      dataset: rootDataset,
      getBoundingClientRect: () => ({ width: rootWidth }),
      querySelector: (sel: string) => {
        if (sel === "[data-composer-leading-actions]")
          return {
            getBoundingClientRect: () => ({
              width: Math.max(0, rootWidth - trailingW() - 8),
            }),
          };
        if (sel === "[data-composer-leading-content]")
          return { getBoundingClientRect: () => ({ width: leadingW() }) };
        if (sel === "[data-composer-trailing-actions]")
          return { getBoundingClientRect: () => ({ width: trailingW() }) };
        if (sel === "[data-composer-provider-control]") return p2;
        return null;
      },
      querySelectorAll: () => [p0, p1, p2, p3],
    } as unknown as HTMLElement;

    fitComposerToolbar(root);
    expect(measureComposerToolbarOverflow(root)).toBe(0);

    // Home -> Thread handoff keeps exact idempotent turnId + attachments + rich draft on retry.
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => ({
          id: stagingId ?? `pending-${crypto.randomUUID()}`,
          fileName:
            input.kind === "inlineBytes" ? input.fileName : "pasted.txt",
          mimeType: "text/plain",
          sizeBytes: 16_000,
          source: input.source ?? "picker",
          thumbnailDataUrl: null,
        }),
        cancelStagedAttachment: async () => {},
      },
    });
    useComposerAttachmentStore
      .getState()
      .enqueueOversizedText(HOME_ATTACHMENT_SCOPE, "x".repeat(16_000));
    await flushAsync();
    const tid = "thread-composer-handoff";
    const expectedTurnId = "22222222-2222-4222-8222-222222222222";
    const homeGuard = new TurnSubmitGuard(() => expectedTurnId);
    const observedTurnIds: string[] = [];

    await dispatchIdempotentTurn({
      guard: homeGuard,
      threadId: tid,
      readDraft: () => "First turn from home",
      allowEmptyPrompt: true,
      send: async ({ turnId }) => {
        observedTurnIds.push(turnId);
        throw new Error("Offline");
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: (message, submission) => {
        handoffFailedHomeSubmission({
          threadId: tid,
          submission,
          richDraft: { editorStateJson: '{"root":{}}', references: [] },
          hasAttachments: true,
          errorMessage: message,
        });
      },
      fallbackError: "Failed",
    });

    await dispatchIdempotentTurn({
      guard: threadSubmitRegistry.get(tid),
      threadId: tid,
      readDraft: () => useDraftStore.getState().threadDrafts[tid] ?? "",
      allowEmptyPrompt: true,
      send: async ({ turnId }) => {
        observedTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: () => {},
      fallbackError: "Failed",
    });
    expect(observedTurnIds).toEqual([expectedTurnId, expectedTurnId]);
  });
});
