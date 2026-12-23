/**
 * Unit tests for `composerDropRouter.ts`, verifying that Tauri native OS drops and HTML5 DOM drops
 * enforce the exact same workspace-boundary validation, directory kind resolution, invalid highlighting,
 * and external attachment routing policy.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  extractDroppedPathsFromTransfer,
  routeComposerDrop,
  shouldInterceptHtmlDrop,
} from "@/features/threads/composer/composerDropRouter";

afterEach(() => {
  resetTestTransports();
});

describe("extractDroppedPathsFromTransfer", () => {
  test("extracts non-comment URIs from text/uri-list and ignores text/plain fallback when URIs exist", () => {
    const paths = extractDroppedPathsFromTransfer({
      getData: (type) => {
        if (type === "text/uri-list") {
          return "# comment\nfile:///repo/src/app.ts\n\nfile:///repo/README.md";
        }
        return "/ignored/plain.txt";
      },
      files: [] as unknown as FileList,
    });
    expect(paths).toEqual([
      "file:///repo/src/app.ts",
      "file:///repo/README.md",
    ]);
  });

  test("falls back to text/plain lines and host file.path when text/uri-list is empty", () => {
    const fileWithHostPath = Object.assign(new File(["hi"], "note.txt"), {
      path: "/external/note.txt",
    });
    const paths = extractDroppedPathsFromTransfer({
      getData: (type) => (type === "text/plain" ? "/repo/src/main.rs" : ""),
      files: [fileWithHostPath] as unknown as FileList,
    });
    expect(paths).toEqual(["/repo/src/main.rs", "/external/note.txt"]);
  });
});

describe("routeComposerDrop", () => {
  test("validates in-workspace Tauri native drops via Rust, upgrades directory kind, highlights invalid entries, and enqueues external paths", async () => {
    const inserted: WorkspaceReference[] = [];
    let appliedValidations: readonly WorkspaceReferenceValidation[] = [];
    const enqueued: string[] = [];

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () => [
          {
            relativePath: "src",
            valid: true,
            kind: "directory",
            issue: null,
          },
          {
            relativePath: "missing.ts",
            valid: false,
            kind: "file",
            issue: "missing",
          },
        ],
      },
    });
    const outcome = await routeComposerDrop(
      {
        kind: "paths",
        paths: ["/repo/src", "/repo/missing.ts", "/outside/photo.png"],
      },
      {
        workspacePath: "/repo",
        workspaceId: "ws-drop-test",
        insertWorkspaceReference: (ref) => inserted.push(ref),
        applyReferenceValidations: (validations) => {
          appliedValidations = validations;
          return validations.filter((v) => !v.valid).length;
        },
        enqueueLocalPaths: (paths) => enqueued.push(...paths),
        stageBrowserFiles: () => {},
      },
    );

    expect(inserted).toEqual([
      { relativePath: "src", label: "src", kind: "directory" },
      { relativePath: "missing.ts", label: "missing.ts", kind: "file" },
    ]);
    expect(appliedValidations).toHaveLength(2);
    expect(enqueued).toEqual(["/outside/photo.png"]);
    expect(outcome.invalidReferenceCount).toBe(1);
    expect(outcome.enqueuedLocalPaths).toEqual(["/outside/photo.png"]);
  });

  test("falls back to inserting raw candidates when Rust validation throws", async () => {
    const inserted: WorkspaceReference[] = [];
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () => {
          throw new Error("IPC busy");
        },
      },
    });
    const outcome = await routeComposerDrop(
      { kind: "paths", paths: ["/repo/src/lib.rs"] },
      {
        workspacePath: "/repo",
        workspaceId: "ws-drop-test",
        insertWorkspaceReference: (ref) => inserted.push(ref),
        applyReferenceValidations: () => 0,
        enqueueLocalPaths: () => {},
        stageBrowserFiles: () => {},
      },
    );

    expect(inserted).toEqual([
      { relativePath: "src/lib.rs", label: "lib.rs", kind: "file" },
    ]);
    expect(outcome.insertedReferences).toHaveLength(1);
    expect(outcome.invalidReferenceCount).toBe(0);
  });

  test("routes HTML5 drops with in-workspace URIs to validated references without staging them as attachments", async () => {
    const inserted: WorkspaceReference[] = [];
    const staged: File[] = [];

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () => [
          {
            relativePath: "docs/guide.md",
            valid: true,
            kind: "file",
            issue: null,
          },
        ],
      },
    });
    const outcome = await routeComposerDrop(
      {
        kind: "transfer",
        paths: ["file:///repo/docs/guide.md"],
        files: [new File(["# guide"], "guide.md")],
      },
      {
        workspacePath: "/repo",
        workspaceId: "ws-drop-test",
        insertWorkspaceReference: (ref) => inserted.push(ref),
        applyReferenceValidations: () => 0,
        enqueueLocalPaths: () => {},
        stageBrowserFiles: (files) => {
          staged.push(...files);
        },
      },
    );

    expect(inserted).toEqual([
      { relativePath: "docs/guide.md", label: "guide.md", kind: "file" },
    ]);
    expect(staged).toHaveLength(0);
    expect(outcome.stagedBrowserFileCount).toBe(0);
  });

  test("routes non-workspace HTML5 drops to browser attachment staging and native drops without workspace to local staging", async () => {
    const staged: File[] = [];
    const enqueued: string[] = [];
    const sampleFile = new File(["img"], "shot.png", { type: "image/png" });

    const htmlOutcome = await routeComposerDrop(
      {
        kind: "transfer",
        paths: [],
        files: [sampleFile],
      },
      {
        workspacePath: "/repo",
        insertWorkspaceReference: () => {},
        enqueueLocalPaths: (paths) => enqueued.push(...paths),
        stageBrowserFiles: (files) => {
          staged.push(...files);
        },
      },
    );
    expect(staged).toEqual([sampleFile]);
    expect(htmlOutcome.stagedBrowserFileCount).toBe(1);

    const nativeNoWs = await routeComposerDrop(
      {
        kind: "paths",
        paths: ["/anywhere/file.txt"],
      },
      {
        workspacePath: null,
        insertWorkspaceReference: () => {},
        enqueueLocalPaths: (paths) => enqueued.push(...paths),
        stageBrowserFiles: () => {},
      },
    );
    expect(enqueued).toEqual(["/anywhere/file.txt"]);
    expect(nativeNoWs.enqueuedLocalPaths).toEqual(["/anywhere/file.txt"]);
  });

  test("deduplicates overlapping URI and file.path workspace entries and preserves external files in mixed HTML5 drops", async () => {
    const inserted: WorkspaceReference[] = [];
    const staged: File[] = [];
    const inWorkspaceFile = Object.assign(new File(["code"], "app.ts"), {
      path: "/repo/src/app.ts",
    });
    const externalFile = Object.assign(new File(["img"], "photo.png"), {
      path: "/outside/photo.png",
    });

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) =>
          references.map((ref) => ({
            relativePath: ref.relativePath,
            valid: true,
            kind: "file" as const,
            issue: null,
          })),
      },
    });
    const outcome = await routeComposerDrop(
      {
        kind: "transfer",
        paths: [
          "file:///repo/src/app.ts",
          "/repo/src/app.ts",
          "/outside/photo.png",
        ],
        files: [inWorkspaceFile, externalFile],
      },
      {
        workspacePath: "/repo",
        workspaceId: "ws-drop-test",
        insertWorkspaceReference: (ref) => inserted.push(ref),
        applyReferenceValidations: () => 0,
        enqueueLocalPaths: () => {},
        stageBrowserFiles: (files) => {
          staged.push(...files);
        },
      },
    );

    expect(inserted).toEqual([
      { relativePath: "src/app.ts", label: "app.ts", kind: "file" },
    ]);
    expect(staged).toEqual([externalFile]);
    expect(outcome.stagedBrowserFileCount).toBe(1);
  });

  test("leaves ordinary plain-text HTML5 drags untouched while allowing workspace drops during streaming", async () => {
    expect(
      shouldInterceptHtmlDrop({
        workspacePath: "/repo",
        dataTransfer: {
          types: ["text/plain"],
          getData: (type) => (type === "text/plain" ? "just normal text" : ""),
          files: [] as unknown as FileList,
        },
      }),
    ).toBe(false);

    expect(
      shouldInterceptHtmlDrop({
        workspacePath: "/repo",
        dataTransfer: {
          types: ["text/plain"],
          getData: (type) => (type === "text/plain" ? "/repo/src/main.rs" : ""),
          files: [] as unknown as FileList,
        },
      }),
    ).toBe(true);

    // While a turn is streaming, attachments are disabled but workspace `@` reference drops remain active.
    const inserted: WorkspaceReference[] = [];
    const enqueued: string[] = [];
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () => [
          {
            relativePath: "src/main.rs",
            valid: true,
            kind: "file",
            issue: null,
          },
        ],
      },
    });
    const outcome = await routeComposerDrop(
      {
        kind: "paths",
        paths: ["/repo/src/main.rs", "/outside/blocked.png"],
      },
      {
        workspacePath: "/repo",
        allowWorkspaceDrops: true,
        allowAttachmentDrops: false,
        insertWorkspaceReference: (ref) => inserted.push(ref),
        applyReferenceValidations: () => 0,
        enqueueLocalPaths: (paths) => enqueued.push(...paths),
        stageBrowserFiles: () => {},
      },
    );
    expect(inserted).toEqual([
      { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
    ]);
    expect(enqueued).toEqual([]);
    expect(outcome.enqueuedLocalPaths).toEqual([]);
  });
});
