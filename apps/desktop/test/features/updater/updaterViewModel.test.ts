/**
 * Unit tests for `updaterViewModel.ts`:
 * - Canonical `isManualDownloadOnly` semantics across packaging kinds and in-app support flags
 * - `deriveAboutUpdateViewModel` status summaries, busy/disabled states, and retry routing
 * - `deriveUpdateDialogViewModel` phase copy, manual-download banners, primary actions, and exit confirmation modes
 */

import { describe, expect, test } from "bun:test";
import type { DesktopUpdateState, HostInfo } from "@pamu/contracts";
import type { PendingUpdateInstallConfirmation } from "@/features/updater/updaterStore";
import {
  deriveAboutUpdateViewModel,
  deriveUpdateDialogViewModel,
  isManualDownloadOnly,
} from "@/features/updater/updaterViewModel";

// Builds a baseline DesktopUpdateState fixture for updater view-model tests.
function makeState(
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: true,
    packagingKind: "nsis",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
    ...overrides,
  };
}

const HOST_INFO: HostInfo = {
  version: "0.1.0",
  platform: "linux",
  logDir: "/home/u/.pamu/logs",
};

describe("isManualDownloadOnly", () => {
  test("returns false whenever inAppUpdateSupported is true", () => {
    expect(
      isManualDownloadOnly(
        makeState({
          inAppUpdateSupported: true,
          packagingKind: "deb",
          availableVersion: "0.2.0",
          status: "available",
        }),
      ),
    ).toBe(false);
  });

  test("returns true for Linux .deb packages and unsupported packages with an available release", () => {
    expect(
      isManualDownloadOnly(
        makeState({
          inAppUpdateSupported: false,
          packagingKind: "deb",
          status: "idle",
          availableVersion: null,
        }),
      ),
    ).toBe(true);

    expect(
      isManualDownloadOnly(
        makeState({
          inAppUpdateSupported: false,
          packagingKind: "unknown",
          status: "available",
          availableVersion: "0.2.0",
        }),
      ),
    ).toBe(true);
  });

  test("returns false for idle/disabled non-deb packages without an available release", () => {
    expect(
      isManualDownloadOnly(
        makeState({
          inAppUpdateSupported: false,
          packagingKind: "unknown",
          status: "idle",
          availableVersion: null,
        }),
      ),
    ).toBe(false);

    expect(
      isManualDownloadOnly(
        makeState({
          inAppUpdateSupported: false,
          packagingKind: "dev",
          status: "disabled",
          availableVersion: null,
        }),
      ),
    ).toBe(false);
  });
});

describe("deriveAboutUpdateViewModel", () => {
  test("derives manual download guidance and action for Linux .deb updates", () => {
    const vm = deriveAboutUpdateViewModel({
      hostInfo: HOST_INFO,
      updateState: makeState({
        status: "available",
        availableVersion: "0.2.0",
        inAppUpdateSupported: false,
        packagingKind: "deb",
        downloadUrl:
          "https://github.com/Buktal/pamu/releases/download/v0.2.0/Pamu_0.2.0_amd64.AppImage",
      }),
      actionPending: false,
      desktopHost: true,
    });

    expect(vm.showManualPackageGuidance).toBe(true);
    expect(vm.externalDownloadUrl).toBe(
      "https://github.com/Buktal/pamu/releases/tag/v0.2.0",
    );
    expect(vm.retryTarget).toBe("dialog");
    expect(vm.statusSummary).toEqual({
      kind: "available",
      tone: "success",
      version: "0.2.0",
      actionKind: "manual_download",
    });
  });

  test("derives checking, disabled, error, and downloading summaries accurately", () => {
    const checkingVm = deriveAboutUpdateViewModel({
      hostInfo: HOST_INFO,
      updateState: makeState({ status: "checking" }),
      actionPending: false,
      desktopHost: true,
    });
    expect(checkingVm.checkBusy).toBe(true);
    expect(checkingVm.checkDisabled).toBe(true);
    expect(checkingVm.checkButtonLabelKey).toBe("updater.checkingAction");
    expect(checkingVm.statusSummary).toEqual({
      kind: "checking",
      tone: "neutral",
      labelKey: "updater.statusChecking",
    });

    const disabledPreviewVm = deriveAboutUpdateViewModel({
      hostInfo: HOST_INFO,
      updateState: makeState({
        status: "disabled",
        inAppUpdateSupported: false,
        packagingKind: "dev",
      }),
      actionPending: false,
      desktopHost: false,
    });
    expect(disabledPreviewVm.checkDisabled).toBe(true);
    expect(disabledPreviewVm.statusSummary).toEqual({
      kind: "disabled",
      tone: "neutral",
      labelKey: "updater.statusDisabledPreview",
    });

    const errorVm = deriveAboutUpdateViewModel({
      hostInfo: HOST_INFO,
      updateState: makeState({ status: "error", errorContext: "check" }),
      actionPending: false,
      desktopHost: true,
    });
    expect(errorVm.checkButtonLabelKey).toBe("updater.retryCheckAction");
    expect(errorVm.retryTarget).toBe("check");
    expect(errorVm.statusSummary).toEqual({ kind: "error" });
  });
});

describe("deriveUpdateDialogViewModel", () => {
  test("derives primary CTA, banner visibility, and locking across updater phases", () => {
    const availableVerifyRetry = deriveUpdateDialogViewModel({
      state: makeState({
        status: "available",
        availableVersion: "0.2.0",
        errorContext: "verify",
        canRetry: true,
      }),
      pendingInstallConfirmation: null,
    });
    expect(availableVerifyRetry.primaryAction).toEqual({
      kind: "download",
      labelKey: "updater.retryDownloadAction",
    });
    expect(availableVerifyRetry.showManualDownloadBanner).toBe(false);

    const debAvailable = deriveUpdateDialogViewModel({
      state: makeState({
        status: "available",
        availableVersion: "0.2.0",
        inAppUpdateSupported: false,
        packagingKind: "deb",
      }),
      pendingInstallConfirmation: null,
    });
    expect(debAvailable.showManualDownloadBanner).toBe(true);
    expect(debAvailable.primaryAction).toEqual({
      kind: "manual_download",
      labelKey: "updater.manualDownloadAction",
    });

    const debIdle = deriveUpdateDialogViewModel({
      state: makeState({
        status: "up-to-date",
        availableVersion: null,
        inAppUpdateSupported: false,
        packagingKind: "deb",
      }),
      pendingInstallConfirmation: null,
    });
    expect(debIdle.showManualDownloadBanner).toBe(false);
    expect(debIdle.primaryAction).toEqual({
      kind: "check",
      labelKey: "updater.checkAction",
    });

    const preparing = deriveUpdateDialogViewModel({
      state: makeState({
        status: "preparing",
        downloadedVersion: "0.2.0",
      }),
      pendingInstallConfirmation: null,
    });
    expect(preparing.hostLocked).toBe(true);
    expect(preparing.locked).toBe(true);
    expect(preparing.headerTone).toBe("info");
    expect(preparing.bodyMode).toBe("settling");
    expect(preparing.settlingStatusKey).toBe("updater.statusPreparing");
  });

  test("classifies unsaved_only, active_work_only, and combined install confirmations via continuationBarrier", () => {
    const baseState = makeState({
      status: "downloaded",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
    });

    const unsavedOnlyConfirm: PendingUpdateInstallConfirmation = {
      activeTurns: 0,
      pendingApprovals: 0,
      unsavedFiles: 1,
      summary: {
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: [
          {
            workspaceId: "ws-1",
            workspaceName: "Pamu",
            relativePath: "src/a.ts",
            hasConflict: false,
            missingOnDisk: false,
          },
        ],
        activeGitDeliveries: [],
        activeCompactions: [],
      },
    };
    const unsavedVm = deriveUpdateDialogViewModel({
      state: baseState,
      pendingInstallConfirmation: unsavedOnlyConfirm,
      savingUnsaved: true,
    });
    expect(unsavedVm.confirmationMode).toBe("unsaved_only");
    expect(unsavedVm.titleKey).toBe("updater.unsavedDialogTitleOnly");
    expect(unsavedVm.footerMode).toBe("confirm_unsaved");
    expect(unsavedVm.locked).toBe(true);

    const combinedVm = deriveUpdateDialogViewModel({
      state: baseState,
      pendingInstallConfirmation: {
        ...unsavedOnlyConfirm,
        activeTurns: 1,
      },
    });
    expect(combinedVm.confirmationMode).toBe("combined");
    expect(combinedVm.titleKey).toBe("updater.unsavedDialogTitleWithWork");
    expect(combinedVm.footerMode).toBe("confirm_unsaved");

    const activeWorkOnlyVm = deriveUpdateDialogViewModel({
      state: baseState,
      pendingInstallConfirmation: {
        activeTurns: 1,
        pendingApprovals: 1,
        unsavedFiles: 0,
        summary: {
          shuttingDown: false,
          activeTurns: [],
          pendingInteractions: [],
          unsavedFiles: [],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
      },
    });
    expect(activeWorkOnlyVm.confirmationMode).toBe("active_work_only");
    expect(activeWorkOnlyVm.titleKey).toBe("updater.dialogTitleConfirmExit");
    expect(activeWorkOnlyVm.footerMode).toBe("confirm_active_work");
  });
});
