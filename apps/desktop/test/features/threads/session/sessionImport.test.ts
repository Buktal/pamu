/**
 * Comprehensive frontend tests for the Native Session Import wizard:
 * eligible Provider instance filtering (including ACP dynamic capability), time/keyword filtering,
 * store lifecycle (workspace-scoped vs global entry, instance switching with stale-response protection,
 * pagination merge, multi-select batch import, external-lock `importAsCopy` clone flow, and query
 * invalidation), single entry point in Settings -> Data & Storage (absent from Sidebar, Workspace
 * `···` menu, and Agent Marketplace Manage view),
 * and three-state (`imported / skipped / failed`) report rendering in zh-CN and en-US.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ImportNativeSessionsRequest,
  ImportNativeSessionsResult,
  ListNativeSessionsRequest,
  ListNativeSessionsResult,
  NativeSessionImportCandidate,
  ProviderCapabilities,
  ProviderInstanceConfig,
  Thread,
  Workspace,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  PROVIDER_UI_CATALOG,
  type ProviderInstanceState,
} from "@/features/providers";
import { MarketplaceManageView } from "@/features/providers/marketplace";
import {
  buildBatchImportItems,
  createSessionImportDialogStore,
  filterEligibleImportInstances,
  filterNativeSessionCandidates,
  formatShortNativeSessionId,
  isCandidateDirectlySelectable,
  mergeNativeSessionPages,
  NativeSessionImportDialogBody,
  NativeSessionImportReportView,
  openNativeSessionImportDialog,
  useSessionImportDialogStore,
} from "@/features/providers/session-import";
import { ImportListSelectionBar } from "@/features/providers/session-import/NativeSessionImportSections";
import { Sidebar } from "@/features/shell/sidebar/Sidebar";
import { WorkspaceSidebarGroup } from "@/features/shell/sidebar/WorkspaceSidebarGroup";
import i18n from "@/i18n";
import { appQueryClient } from "@/lib/queryClient";

const NOW_MS = 1_765_000_000_000;
const HOUR_MS = 3_600_000;

// Builds a synthetic ProviderInstanceState fixture with customizable capability overrides.
function makeInstanceState(params: {
  id: string;
  providerKind: ProviderInstanceConfig["providerKind"];
  displayName: string;
  enabled?: boolean;
  capabilitiesOverride?: Partial<ProviderCapabilities>;
}): ProviderInstanceState {
  const baseCaps = DEFAULT_PROVIDER_CAPABILITIES[params.providerKind];
  const config: ProviderInstanceConfig["config"] =
    params.providerKind === "claude"
      ? {
          providerKind: "claude",
          binaryPath: null,
          homePath: null,
          customModels: [],
        }
      : params.providerKind === "codex"
        ? {
            providerKind: "codex",
            binaryPath: null,
            homePath: null,
            shadowHomePath: null,
            customModels: [],
          }
        : params.providerKind === "opencode"
          ? {
              providerKind: "opencode",
              binaryPath: null,
              serverUrl: null,
              serverPasswordSecretRef: null,
              customModels: [],
            }
          : params.providerKind === "pi"
            ? {
                providerKind: "pi",
                binaryPath: null,
                launchArgs: null,
                customModels: [],
              }
            : params.providerKind === "antigravity"
              ? {
                  providerKind: "antigravity",
                  binaryPath: null,
                  authMethod: "oauth-personal",
                  apiKeySecretRef: null,
                  gcpProject: null,
                  gcpLocation: null,
                  customModels: [],
                }
              : {
                  providerKind: "acp",
                  source: "local",
                  agentId: null,
                  commandPath: "/usr/local/bin/custom-acp",
                  commandArgs: [],
                  authMethodId: null,
                  distribution: null,
                  customModels: [],
                };
  const instance: ProviderInstanceConfig = {
    id: params.id,
    providerKind: params.providerKind,
    displayName: params.displayName,
    enabled: params.enabled ?? true,
    builtinDefault: params.id === "claude",
    accentColor: null,
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
    environment: [],
    config,
    hiddenModels: [],
    favoriteModels: [],
    costMultiplierBps: null,
  };
  return {
    instance,
    meta: PROVIDER_UI_CATALOG[params.providerKind],
    configuredPath: null,
    readiness: {
      kind: "ready",
      cliAvailable: true,
      canEnterWorkbench: true,
      version: "1.0.0",
      executablePath: null,
      auth: { status: "authenticated", account: null, label: null },
      errorReason: null,
      diagnostics: [],
      negotiatedCapabilities: null,
      authMethods: [],
    },
    capabilities: { ...baseCaps, ...params.capabilitiesOverride },
    capabilitiesNegotiated: Boolean(params.capabilitiesOverride),
    isProbing: false,
    isDefault: params.id === "claude",
  };
}

// Builds a synthetic NativeSessionImportCandidate fixture.
function makeCandidate(
  overrides: Partial<NativeSessionImportCandidate> = {},
): NativeSessionImportCandidate {
  return {
    nativeSessionId: "claude-sess-abcdef1234567890",
    instanceId: "claude",
    provider: "claude",
    title: "Refactor auth middleware",
    preview: "Let's tighten token validation",
    workspacePath: "/repos/pamu",
    updatedAt: NOW_MS - 2 * HOUR_MS,
    createdAt: NOW_MS - 4 * HOUR_MS,
    messageCount: 12,
    modelId: "claude-sonnet-4",
    existingThreadId: null,
    existingThreadArchived: false,
    externalLock: { status: "free" },
    ...overrides,
  };
}

// Builds a synthetic imported Thread record returned in import outcomes.
function makeImportedThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-imported-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Refactor auth middleware",
    isTitleLocked: false,
    nativeSessionId: "claude-sess-abcdef1234567890",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: NOW_MS,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "ask",
    modelId: "claude-sonnet-4",
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: NOW_MS - 4 * HOUR_MS,
    updatedAt: NOW_MS,
    ...overrides,
  };
}

// Builds a synthetic Workspace fixture for sidebar entry-point tests.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    name: "pamu",
    path: "/repos/pamu",
    isGitRepo: false,
    available: true,
    gitBranch: null,
    lastOpenedAt: NOW_MS,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Renders a React node to static markup wrapped in the desktop query, i18n, and tooltip providers.
function renderMarkup(node: ReturnType<typeof createElement>): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TooltipProvider, null, node),
      ),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  useSessionImportDialogStore.getState().reset();
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
});

describe("Native Session Import domain model", () => {
  test("filters enabled instances advertising listNativeSessions including negotiated ACP and excluding unsupported/disabled", () => {
    const instances = [
      makeInstanceState({
        id: "claude",
        providerKind: "claude",
        displayName: "Claude Code",
      }),
      makeInstanceState({
        id: "codex-disabled",
        providerKind: "codex",
        displayName: "Codex (Disabled)",
        enabled: false,
      }),
      makeInstanceState({
        id: "acp-no-list",
        providerKind: "acp",
        displayName: "Generic ACP (No List)",
      }),
      makeInstanceState({
        id: "acp-with-list",
        providerKind: "acp",
        displayName: "Custom ACP (Listable)",
        capabilitiesOverride: { listNativeSessions: true },
      }),
      makeInstanceState({
        id: "antigravity-default",
        providerKind: "antigravity",
        displayName: "Antigravity",
      }),
    ];

    const eligible = filterEligibleImportInstances(instances);
    expect(eligible.map((item) => item.instance.id)).toEqual([
      "claude",
      "acp-with-list",
    ]);
  });

  test("filters candidates by time range and keyword across title, native ID, and workspace path", () => {
    const recent = makeCandidate({
      nativeSessionId: "sess-recent-0001",
      title: "Fix SQLite lock",
      workspacePath: "/repos/alpha",
      updatedAt: NOW_MS - 3 * HOUR_MS,
    });
    const fiveDaysAgo = makeCandidate({
      nativeSessionId: "sess-week-0002",
      title: "Add sidebar search",
      workspacePath: "/repos/beta",
      updatedAt: NOW_MS - 5 * 24 * HOUR_MS,
    });
    const fortyDaysAgo = makeCandidate({
      nativeSessionId: "sess-old-0003",
      title: "Legacy migration",
      workspacePath: "/repos/gamma",
      updatedAt: NOW_MS - 40 * 24 * HOUR_MS,
    });

    const all = [recent, fiveDaysAgo, fortyDaysAgo];
    expect(
      filterNativeSessionCandidates(all, {
        timeRange: "24h",
        keyword: "",
        nowMs: NOW_MS,
      }).map((c) => c.nativeSessionId),
    ).toEqual(["sess-recent-0001"]);

    expect(
      filterNativeSessionCandidates(all, {
        timeRange: "7d",
        keyword: "",
        nowMs: NOW_MS,
      }).map((c) => c.nativeSessionId),
    ).toEqual(["sess-recent-0001", "sess-week-0002"]);

    expect(
      filterNativeSessionCandidates(all, {
        timeRange: "all",
        keyword: "BETA",
        nowMs: NOW_MS,
      }).map((c) => c.nativeSessionId),
    ).toEqual(["sess-week-0002"]);

    expect(
      filterNativeSessionCandidates(all, {
        timeRange: "all",
        keyword: "sess-old",
        nowMs: NOW_MS,
      }).map((c) => c.nativeSessionId),
    ).toEqual(["sess-old-0003"]);
  });

  test("formats short IDs, deduplicates paginated pages, and blocks direct selection for imported or externally locked rows", () => {
    expect(formatShortNativeSessionId("short-id")).toBe("short-id");
    expect(formatShortNativeSessionId("claude-sess-abcdef1234567890")).toBe(
      "claude-s…7890",
    );

    const selectable = makeCandidate({ nativeSessionId: "s-1" });
    const imported = makeCandidate({
      nativeSessionId: "s-2",
      existingThreadId: "t-existing",
    });
    const locked = makeCandidate({
      nativeSessionId: "s-3",
      externalLock: { status: "held", pid: 4242, processName: "claude" },
    });

    expect(isCandidateDirectlySelectable(selectable)).toBe(true);
    expect(isCandidateDirectlySelectable(imported)).toBe(false);
    expect(isCandidateDirectlySelectable(locked)).toBe(false);

    const merged = mergeNativeSessionPages(
      [selectable, imported],
      [imported, locked],
    );
    expect(merged.map((c) => c.nativeSessionId)).toEqual(["s-1", "s-2", "s-3"]);

    const batch = buildBatchImportItems({
      candidates: merged,
      selectedIds: new Set(["s-1", "s-2", "s-3"]),
      scopedWorkspaceId: "ws-1",
      scopedWorkspacePath: "/repos/pamu",
      scope: "current",
    });
    expect(batch).toEqual([
      {
        nativeSessionId: "s-1",
        workspaceId: "ws-1",
        workspacePath: "/repos/pamu",
        importAsCopy: false,
      },
    ]);
  });
});

describe("Native Session Import dialog store lifecycle", () => {
  test("supports workspace-scoped and global entries, instance switching with stale-response protection, and pagination", async () => {
    const listCalls: ListNativeSessionsRequest[] = [];
    let resolveSlowClaude!: (res: ListNativeSessionsResult) => void;

    installTestTransports({
      agent: {
        listNativeSessions: (req) => {
          listCalls.push(req);
          if (req.instanceId === "claude" && req.cursor === null) {
            return new Promise<ListNativeSessionsResult>((resolve) => {
              resolveSlowClaude = resolve;
            });
          }
          if (req.instanceId === "codex" && req.cursor === null) {
            return Promise.resolve({
              instanceId: "codex",
              sessions: [
                makeCandidate({
                  nativeSessionId: "codex-1",
                  instanceId: "codex",
                  provider: "codex",
                  title: "Codex Page 1",
                }),
              ],
              nextCursor: "pamu:scan:1:c2",
              truncated: false,
            });
          }
          return Promise.resolve({
            instanceId: req.instanceId,
            sessions: [
              makeCandidate({
                nativeSessionId: "codex-2",
                instanceId: "codex",
                provider: "codex",
                title: "Codex Page 2",
              }),
            ],
            nextCursor: null,
            truncated: true,
          });
        },
        importNativeSessions: async () => ({
          outcomes: [],
          importedCount: 0,
          skippedCount: 0,
          failedCount: 0,
        }),
      },
    });

    const store = createSessionImportDialogStore();

    // Workspace entry defaults to `current` scope.
    store.getState().openDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
    });
    expect(store.getState().scope).toBe("current");

    // Start slow claude scan, then switch immediately to codex before claude resolves.
    const slowScan = store.getState().selectInstance("claude");
    await store.getState().selectInstance("codex");
    resolveSlowClaude({
      instanceId: "claude",
      sessions: [makeCandidate({ nativeSessionId: "stale-claude" })],
      nextCursor: null,
      truncated: false,
    });
    await slowScan;

    // Stale claude response must be dropped; codex page 1 stays active.
    expect(store.getState().selectedInstanceId).toBe("codex");
    expect(store.getState().sessions.map((s) => s.nativeSessionId)).toEqual([
      "codex-1",
    ]);
    expect(listCalls[1]?.workspacePath).toBe("/repos/pamu");

    // Load page 2 via cursor pagination.
    await store.getState().loadMore();
    expect(store.getState().sessions.map((s) => s.nativeSessionId)).toEqual([
      "codex-1",
      "codex-2",
    ]);
    expect(store.getState().nextCursor).toBeNull();
    expect(store.getState().truncated).toBe(true);

    // Switch scope to `all` directories clears workspacePath filter.
    await store.getState().setScope("all");
    expect(listCalls[listCalls.length - 1]?.workspacePath).toBeNull();

    // Global entry defaults to `all` scope even when active workspace metadata is passed.
    store.getState().openDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      defaultScope: "all",
    });
    expect(store.getState().scope).toBe("all");
  });

  test("executes multi-select batch import, external-lock importAsCopy clone, query invalidation, and returnToList rescan", async () => {
    let scanCount = 0;
    const importCalls: ImportNativeSessionsRequest[] = [];
    const invalidateSpy = spyOn(appQueryClient, "invalidateQueries");

    const selectableA = makeCandidate({ nativeSessionId: "sess-a" });
    const selectableB = makeCandidate({ nativeSessionId: "sess-b" });
    const lockedC = makeCandidate({
      nativeSessionId: "sess-locked",
      externalLock: { status: "held", pid: 9001, processName: "claude" },
    });

    installTestTransports({
      agent: {
        listNativeSessions: async () => {
          scanCount += 1;
          return {
            instanceId: "claude",
            sessions: [selectableA, selectableB, lockedC],
            nextCursor: null,
            truncated: false,
          };
        },
        importNativeSessions: async (req) => {
          importCalls.push(req);
          if (req.items[0]?.importAsCopy) {
            return {
              outcomes: [
                {
                  nativeSessionId: "sess-locked",
                  kind: "imported",
                  thread: makeImportedThread({
                    id: "thread-copy-1",
                    nativeSessionId: "sess-locked-forked-copy",
                  }),
                  existingThreadId: null,
                  importedTurnCount: 5,
                  historyTruncated: false,
                  permissionClamped: true,
                  failureCode: null,
                  message: null,
                },
              ],
              importedCount: 1,
              skippedCount: 0,
              failedCount: 0,
            };
          }
          return {
            outcomes: [
              {
                nativeSessionId: "sess-a",
                kind: "imported",
                thread: makeImportedThread({ id: "thread-a" }),
                existingThreadId: null,
                importedTurnCount: 12,
                historyTruncated: true,
                permissionClamped: true,
                failureCode: null,
                message: null,
              },
              {
                nativeSessionId: "sess-b",
                kind: "already_imported",
                thread: null,
                existingThreadId: "thread-existing-b",
                importedTurnCount: 0,
                historyTruncated: false,
                permissionClamped: false,
                failureCode: null,
                message: null,
              },
            ],
            importedCount: 1,
            skippedCount: 1,
            failedCount: 0,
          };
        },
      },
    });

    try {
      const store = createSessionImportDialogStore();
      store.getState().openDialog({
        workspaceId: "ws-1",
        workspacePath: "/repos/pamu",
      });
      await store.getState().selectInstance("claude");

      // Trying to select locked row is ignored; selectable rows toggle cleanly.
      store.getState().toggleSelectCandidate("sess-locked");
      expect(store.getState().selectedIds).toEqual([]);
      store.getState().selectAllCandidates(["sess-a", "sess-b", "sess-locked"]);
      expect(store.getState().selectedIds).toEqual(["sess-a", "sess-b"]);

      const batchReport = await store.getState().importSelected();
      expect(batchReport?.importedCount).toBe(1);
      expect(batchReport?.skippedCount).toBe(1);
      expect(importCalls[0]?.items).toEqual([
        {
          nativeSessionId: "sess-a",
          workspaceId: "ws-1",
          workspacePath: "/repos/pamu",
          importAsCopy: false,
        },
        {
          nativeSessionId: "sess-b",
          workspaceId: "ws-1",
          workspacePath: "/repos/pamu",
          importAsCopy: false,
        },
      ]);
      expect(invalidateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      const callsAfterFirst = invalidateSpy.mock.calls.length;

      // Returning to list clears report and triggers fresh scan.
      await store.getState().returnToList();
      expect(store.getState().report).toBeNull();
      expect(scanCount).toBe(2);

      // Inline external-lock clone sends `importAsCopy: true`.
      const copyReport = await store.getState().importCandidateAsCopy(lockedC);
      expect(copyReport?.importedCount).toBe(1);
      expect(importCalls[1]?.items).toEqual([
        {
          nativeSessionId: "sess-locked",
          workspaceId: "ws-1",
          workspacePath: "/repos/pamu",
          importAsCopy: true,
        },
      ]);
      expect(invalidateSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  test("discards stale importSelected settlement when dialog is closed and reopened mid-import", async () => {
    let resolveSlowImport!: (res: ImportNativeSessionsResult) => void;
    const candidateA = makeCandidate({
      nativeSessionId: "sess-a",
      title: "Session A",
    });

    installTestTransports({
      agent: {
        listNativeSessions: async () => ({
          instanceId: "claude",
          sessions: [candidateA],
          nextCursor: null,
          truncated: false,
        }),
        importNativeSessions: () =>
          new Promise<ImportNativeSessionsResult>((resolve) => {
            resolveSlowImport = resolve;
          }),
      },
    });

    const store = createSessionImportDialogStore();
    store.getState().openDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/one",
    });
    await store.getState().selectInstance("claude");
    store.getState().toggleSelectCandidate("sess-a");

    const importPromise = store.getState().importSelected();
    expect(store.getState().importing).toBe(true);

    // Reopen dialog for workspace 2 while workspace 1 import is still pending.
    store.getState().openDialog({
      workspaceId: "ws-2",
      workspacePath: "/repos/two",
    });
    expect(store.getState().open).toBe(true);
    expect(store.getState().scopedWorkspaceId).toBe("ws-2");
    expect(store.getState().importing).toBe(false);
    expect(store.getState().report).toBeNull();

    resolveSlowImport({
      outcomes: [],
      importedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
    const staleReport = await importPromise;
    expect(staleReport).toBeNull();
    expect(store.getState().scopedWorkspaceId).toBe("ws-2");
    expect(store.getState().report).toBeNull();
    expect(store.getState().importError).toBeNull();
  });
});

describe("Native Session Import entry points & wizard UI rendering", () => {
  test("excludes import entry from Sidebar, Workspace overflow menu, and Agent Marketplace Manage view", () => {
    const sidebarHtml = renderMarkup(createElement(Sidebar));
    expect(sidebarHtml).not.toContain(
      'data-testid="sidebar-import-native-sessions"',
    );

    const manageHtml = renderMarkup(
      createElement(MarketplaceManageView, { onBackToStore: () => {} }),
    );
    expect(manageHtml).not.toContain(
      'data-testid="marketplace-import-native-sessions-button"',
    );

    const workspaceGroupHtml = renderMarkup(
      createElement(WorkspaceSidebarGroup, {
        workspace: makeWorkspace({ isGitRepo: false }),
        threads: [makeImportedThread()],
        activeThreadId: null,
        isSelectedWorkspace: false,
        isCollapsed: false,
        locale: "zh-CN",
        hostActionsAvailable: true,
        onToggleCollapse: () => {},
        onSelectThread: () => {},
        onQuickNewThread: () => {},
        onRelocate: () => {},
        onRequestRemove: () => {},
        onRenameThread: async () => true,
        onTogglePinThread: async () => {},
        onArchiveThread: async () => {},
        onRequestDeleteThread: () => {},
      }),
    );
    expect(workspaceGroupHtml).not.toContain(
      'data-testid="workspace-menu-import-native-sessions"',
    );
    expect(workspaceGroupHtml).not.toContain(
      'data-testid="workspace-context-import-native-sessions"',
    );

    // Imperative launcher updates singleton store cleanly.
    openNativeSessionImportDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
    });
    expect(useSessionImportDialogStore.getState().open).toBe(true);
    expect(useSessionImportDialogStore.getState().scope).toBe("current");
  });

  test("renders candidate cards with already-imported jump badge, Claude external-lock warning + copy CTA, and truncation notice", async () => {
    const claude = makeInstanceState({
      id: "claude",
      providerKind: "claude",
      displayName: "Claude Code",
    });
    const codex = makeInstanceState({
      id: "codex",
      providerKind: "codex",
      displayName: "Codex CLI",
    });

    const normalCandidate = makeCandidate({
      nativeSessionId: "claude-normal-1234567890",
      title: "Design session import wizard",
    });
    const importedCandidate = makeCandidate({
      nativeSessionId: "claude-imported-99999999",
      title: "Already managed thread",
      existingThreadId: "thread-99",
    });
    const lockedCandidate = makeCandidate({
      nativeSessionId: "claude-locked-88888888",
      title: "Active terminal session",
      externalLock: { status: "held", pid: 7742, processName: "claude" },
    });

    const htmlZh = renderMarkup(
      createElement(NativeSessionImportDialogBody, {
        eligibleInstances: [claude, codex],
        selectedInstanceId: "claude",
        scopedWorkspaceName: "pamu",
        hasWorkspaceScope: true,
        scope: "current",
        timeRange: "all",
        keyword: "",
        sessions: [normalCandidate, importedCandidate, lockedCandidate],
        nextCursor: null,
        truncated: true,
        loading: false,
        loadingMore: false,
        loadError: null,
        selectedIds: ["claude-normal-1234567890"],
        importing: false,
        importingCount: 0,
        importingCopySessionId: null,
        importError: null,
        report: null,
        locale: "zh-CN",
        nowMs: NOW_MS,
        onSelectInstance: () => {},
        onChangeScope: () => {},
        onChangeTimeRange: () => {},
        onChangeKeyword: () => {},
        onReload: () => {},
        onLoadMore: () => {},
        onToggleSelect: () => {},
        onSelectAllVisible: () => {},
        onClearSelection: () => {},
        onImportSelected: () => {},
        onImportAsCopy: () => {},
        onJumpToThread: () => {},
        onBackToList: () => {},
        onClose: () => {},
      }),
    );

    expect(htmlZh).toContain('data-testid="import-provider-item-claude"');
    expect(htmlZh).toContain('data-testid="import-provider-item-codex"');
    expect(htmlZh).toContain("Design session import wizard");
    expect(htmlZh).toContain("已导入 · 跳转");
    expect(htmlZh).toContain(
      'data-testid="native-session-jump-claude-imported-99999999"',
    );
    expect(htmlZh).toContain(
      'data-testid="native-session-lock-warning-claude-locked-88888888"',
    );
    expect(htmlZh).toContain('role="note"');
    expect(htmlZh).not.toContain('role="alert"');
    expect(htmlZh).toContain("PID 7742");
    expect(htmlZh).toContain("克隆副本导入");
    expect(htmlZh).toContain("已达到单次扫描上限或扫描超时");
    expect(htmlZh).toContain("导入已选对话（1）");

    await i18n.changeLanguage("en-US");
    const htmlEn = renderMarkup(
      createElement(NativeSessionImportDialogBody, {
        eligibleInstances: [],
        selectedInstanceId: null,
        scopedWorkspaceName: null,
        hasWorkspaceScope: false,
        scope: "all",
        timeRange: "all",
        keyword: "",
        sessions: [],
        nextCursor: null,
        truncated: false,
        loading: false,
        loadingMore: false,
        loadError: null,
        selectedIds: [],
        importing: false,
        importingCount: 0,
        importingCopySessionId: null,
        importError: null,
        report: null,
        locale: "en-US",
        onSelectInstance: () => {},
        onChangeScope: () => {},
        onChangeTimeRange: () => {},
        onChangeKeyword: () => {},
        onReload: () => {},
        onLoadMore: () => {},
        onToggleSelect: () => {},
        onSelectAllVisible: () => {},
        onClearSelection: () => {},
        onImportSelected: () => {},
        onImportAsCopy: () => {},
        onJumpToThread: () => {},
        onBackToList: () => {},
        onClose: () => {},
      }),
    );
    expect(htmlEn).toContain(
      'data-testid="native-session-import-empty-instances"',
    );
    expect(htmlEn).toContain("No enabled agents support chat import");
  });

  test("renders three-state batch report with imported/skipped/failed counts, permission clamp, truncation, and jump links", () => {
    const report: ImportNativeSessionsResult = {
      importedCount: 1,
      skippedCount: 1,
      failedCount: 1,
      outcomes: [
        {
          nativeSessionId: "sess-ok-1",
          kind: "imported",
          thread: makeImportedThread({
            id: "thread-new-1",
            title: "Imported API refactor",
          }),
          existingThreadId: null,
          importedTurnCount: 200,
          historyTruncated: true,
          permissionClamped: true,
          failureCode: null,
          message: null,
        },
        {
          nativeSessionId: "sess-dup-2",
          kind: "already_imported",
          thread: null,
          existingThreadId: "thread-existing-2",
          importedTurnCount: 0,
          historyTruncated: false,
          permissionClamped: false,
          failureCode: null,
          message: null,
        },
        {
          nativeSessionId: "sess-fail-3",
          kind: "failed",
          thread: null,
          existingThreadId: null,
          importedTurnCount: 0,
          historyTruncated: false,
          permissionClamped: false,
          failureCode: "native_session_external_lock_held",
          message: "locked externally",
        },
      ],
    };

    const html = renderMarkup(
      createElement(NativeSessionImportReportView, {
        report,
        onJumpToThread: () => {},
        onBackToList: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('data-testid="import-report-count-imported"');
    expect(html).toContain('data-testid="import-report-count-skipped"');
    expect(html).toContain('data-testid="import-report-count-failed"');
    expect(html).toContain("Imported API refactor");
    expect(html).toContain("权限已自动降为询问模式");
    expect(html).toContain("历史已按上限截断");
    expect(html).toContain("已还原 200 条只读回复");
    expect(html).toContain('data-testid="import-outcome-open-sess-ok-1"');
    expect(html).toContain('data-testid="import-outcome-open-sess-dup-2"');
    expect(html).toContain("lucide-link-2");
    expect(html).toContain("跳转到已有对话");
    expect(html).toContain(
      "该外部对话正在被其他命令行工具占用，请先关闭后再导入。",
    );
  });

  test("preserves hidden selected candidates across filter changes and surfaces hidden count", async () => {
    const sessA = makeCandidate({
      nativeSessionId: "sess-a",
      title: "Alpha task",
    });
    const sessB = makeCandidate({
      nativeSessionId: "sess-b",
      title: "Beta task",
    });
    const sessC = makeCandidate({
      nativeSessionId: "sess-c",
      title: "Beta follow-up",
    });

    installTestTransports({
      agent: {
        listNativeSessions: async () => ({
          instanceId: "claude",
          sessions: [sessA, sessB, sessC],
          nextCursor: null,
          truncated: false,
        }),
        importNativeSessions: async () => ({
          outcomes: [],
          importedCount: 0,
          skippedCount: 0,
          failedCount: 0,
        }),
      },
    });

    const store = createSessionImportDialogStore();
    store.getState().openDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
    });
    await store.getState().selectInstance("claude");
    store.getState().toggleSelectCandidate("sess-a");
    store.getState().selectAllCandidates(["sess-b", "sess-c"]);
    expect(store.getState().selectedIds).toEqual([
      "sess-a",
      "sess-b",
      "sess-c",
    ]);

    store.getState().deselectCandidates(["sess-b", "sess-c"]);
    expect(store.getState().selectedIds).toEqual(["sess-a"]);

    const claude = makeInstanceState({
      id: "claude",
      providerKind: "claude",
      displayName: "Claude Code",
    });
    const html = renderMarkup(
      createElement(NativeSessionImportDialogBody, {
        eligibleInstances: [claude],
        selectedInstanceId: "claude",
        scopedWorkspaceName: "pamu",
        hasWorkspaceScope: true,
        scope: "current",
        timeRange: "all",
        keyword: "Beta",
        sessions: [sessA, sessB, sessC],
        nextCursor: null,
        truncated: false,
        loading: false,
        loadingMore: false,
        loadError: null,
        selectedIds: ["sess-a"],
        importing: false,
        importingCount: 0,
        importingCopySessionId: null,
        importError: null,
        report: null,
        locale: "zh-CN",
        nowMs: NOW_MS,
        onSelectInstance: () => {},
        onChangeScope: () => {},
        onChangeTimeRange: () => {},
        onChangeKeyword: () => {},
        onReload: () => {},
        onLoadMore: () => {},
        onToggleSelect: () => {},
        onSelectAllVisible: () => {},
        onClearSelection: () => {},
        onImportSelected: () => {},
        onImportAsCopy: () => {},
        onJumpToThread: () => {},
        onBackToList: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("已选 1 项（1 项被当前筛选隐藏）");
    expect(html).toContain("导入已选对话（1）");

    await i18n.changeLanguage("en-US");
    const barHtml = renderMarkup(
      createElement(ImportListSelectionBar, {
        visibleCount: 2,
        visibleSelectableIds: ["sess-b", "sess-c"],
        visibleSelectedCount: 2,
        hiddenSelectedCount: 1,
        loading: false,
        loadError: null,
        importing: false,
        onSelectAllVisible: () => {},
        onDeselectVisible: () => {},
        onClearSelection: () => {},
      }),
    );
    expect(barHtml).toContain("Deselect visible");
    expect(barHtml).toContain('<label for="');
  });

  test("round12: failed loadMore preserves sessions and selectedIds and sets loadMoreError", async () => {
    let listCalls = 0;
    const sessA = makeCandidate({ nativeSessionId: "sess-a", title: "Page 1" });
    installTestTransports({
      agent: {
        listNativeSessions: async () => {
          listCalls += 1;
          if (listCalls === 1) {
            return {
              instanceId: "claude",
              sessions: [sessA],
              nextCursor: "cursor-2",
              truncated: false,
            };
          }
          throw new Error("append timeout");
        },
        importNativeSessions: async () => ({
          outcomes: [],
          importedCount: 0,
          skippedCount: 0,
          failedCount: 0,
        }),
      },
    });

    const store = createSessionImportDialogStore();
    store.getState().openDialog({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
    });
    await store.getState().selectInstance("claude");
    store.getState().toggleSelectCandidate("sess-a");
    await store.getState().loadMore();

    expect(store.getState().sessions.map((s) => s.nativeSessionId)).toEqual([
      "sess-a",
    ]);
    expect(store.getState().selectedIds).toEqual(["sess-a"]);
    expect(store.getState().loadError).toBeNull();
    expect(store.getState().loadMoreError).toContain("append timeout");
  });
});
