/**
 * Unit tests for storage quota formatting, structured CommandFailure error detection,
 * and quota/export client transport delegation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { StorageQuotaStatus, Thread } from "@pamu/contracts";
import {
  createThread,
  deleteThread,
  exportThread,
  getStorageQuota,
  sendTurn,
  subscribeStorageQuota,
} from "@/agent/client";
import { CommandFailure, hasCommandFailureCode } from "@/agent/errors";
import {
  computeStorageUsagePercent,
  DEFAULT_HISTORY_QUOTA_BYTES,
  formatStorageBytes,
  isStorageQuotaExceededError,
} from "@/features/storage/storageUtils";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

// Builds a deterministic active thread fixture for storage quota client tests.
function makeActiveThread(): Thread {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    workspaceId: "ws-1",
    workspace: "D:/repo/demo",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "季度复盘: /导出*测试?",
    titleLocked: true,
    nativeSession: "native-1",
    activeBindingId: null,
    bindingCount: 1,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importedFromNative: false,
    importSourceProvider: null,
    importHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    contextUsagePending: false,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_004_000,
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("storageUtils", () => {
  test("formats byte sizes using clean binary units", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(1024)).toBe("1.0 KiB");
    expect(formatStorageBytes(870.4 * 1024 * 1024)).toBe("870.4 MiB");
    expect(formatStorageBytes(DEFAULT_HISTORY_QUOTA_BYTES)).toBe("1.00 GiB");
  });

  test("computes clamped usage percentage across normal, warning, and exceeded states", () => {
    const base: StorageQuotaStatus = {
      level: "warning",
      usedBytes: 912_680_550,
      limitBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      warningBytes: 912_680_550,
      totalFileBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      reclaimableBytes: 0,
      usageRatio: 0.85,
      readOnly: false,
    };
    expect(computeStorageUsagePercent(base)).toBe(85);
    expect(
      computeStorageUsagePercent({ ...base, usageRatio: 1.25, readOnly: true }),
    ).toBe(100);
    expect(computeStorageUsagePercent({ ...base, usageRatio: -0.2 })).toBe(0);
  });

  test("detects storage quota exceeded structured CommandFailure errors", () => {
    expect(
      isStorageQuotaExceededError(
        new CommandFailure({
          code: "storage_quota_exceeded",
          message: "本地历史存储已达上限",
        }),
      ),
    ).toBe(true);
    expect(isStorageQuotaExceededError(new Error("本地历史存储已达上限"))).toBe(
      false,
    );
    expect(isStorageQuotaExceededError("网络异常")).toBe(false);
    expect(isStorageQuotaExceededError(null)).toBe(false);
  });
});

describe("storage quota & export client transport seam", () => {
  test("propagates read-only quota CommandFailure on create/send, permits export, and recovers after delete", async () => {
    const activeThread = makeActiveThread();
    const quotaEvents = createEventChannel<StorageQuotaStatus>();
    const exceededQuota: StorageQuotaStatus = {
      level: "exceeded",
      usedBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      limitBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      warningBytes: Math.round(DEFAULT_HISTORY_QUOTA_BYTES * 0.85),
      totalFileBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      reclaimableBytes: 0,
      usageRatio: 1,
      readOnly: true,
    };
    const recoveredQuota: StorageQuotaStatus = {
      level: "normal",
      usedBytes: 1024,
      limitBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      warningBytes: Math.round(DEFAULT_HISTORY_QUOTA_BYTES * 0.85),
      totalFileBytes: 4096,
      reclaimableBytes: 0,
      usageRatio: 1024 / DEFAULT_HISTORY_QUOTA_BYTES,
      readOnly: false,
    };
    let currentQuota: StorageQuotaStatus = exceededQuota;

    installTestTransports({
      agent: {
        getStorageQuota: async () => currentQuota,
        subscribeStorageQuota: quotaEvents.subscribe,
        createThread: async (input) => {
          if (currentQuota.readOnly) {
            throw createCommandFailure(
              "storage_quota_exceeded",
              "History storage quota reached",
              "PAMU-QUOTA-1",
            );
          }
          return {
            ...activeThread,
            id: "thread-after-recovery",
            workspace: input.workspace,
          };
        },
        sendTurn: async () => {
          if (currentQuota.readOnly) {
            throw createCommandFailure(
              "storage_quota_exceeded",
              "History storage quota reached",
              "PAMU-QUOTA-2",
            );
          }
        },
        exportThread: async ({ format }) => ({
          saved: true,
          filePath: `pamu-export.${format === "json" ? "json" : "md"}`,
          format,
          bytesWritten: 256,
          turnCount: 1,
        }),
        deleteThread: async (threadId) => {
          currentQuota = recoveredQuota;
          quotaEvents.emit(currentQuota);
          return {
            threadId,
            stoppedActiveTurn: false,
            closedPendingInteractions: 0,
            reclaimedPages: 4,
          };
        },
      },
    });

    const observed: StorageQuotaStatus[] = [];
    const unlisten = await subscribeStorageQuota((status) => {
      observed.push(status);
    });
    quotaEvents.emit(exceededQuota);

    const exceeded = await getStorageQuota();
    expect(exceeded.level).toBe("exceeded");
    expect(exceeded.readOnly).toBe(true);

    let createErr: unknown;
    try {
      await createThread({
        workspace: "D:/repo/demo",
        provider: activeThread.provider,
      });
    } catch (error) {
      createErr = error;
    }
    expect(hasCommandFailureCode(createErr, "storage_quota_exceeded")).toBe(
      true,
    );
    expect(isStorageQuotaExceededError(createErr)).toBe(true);

    let sendErr: unknown;
    try {
      await sendTurn({
        threadId: activeThread.id,
        turnId: "turn-blocked",
        prompt: "hello",
      });
    } catch (error) {
      sendErr = error;
    }
    expect(hasCommandFailureCode(sendErr, "storage_quota_exceeded")).toBe(true);

    const exported = await exportThread({
      threadId: activeThread.id,
      format: "json",
    });
    expect(exported.saved).toBe(true);
    expect(exported.turnCount).toBe(1);
    expect(exported.bytesWritten).toBeGreaterThan(0);

    await deleteThread(activeThread.id);
    const recovered = await getStorageQuota();
    expect(recovered.readOnly).toBe(false);
    expect(recovered.level).toBe("normal");
    expect(observed).toHaveLength(2);

    const created = await createThread({
      workspace: "D:/repo/demo",
      provider: activeThread.provider,
    });
    expect(created.workspace).toBe("D:/repo/demo");

    unlisten();
    quotaEvents.emit(exceededQuota);
    expect(observed).toHaveLength(2);
  });
});
