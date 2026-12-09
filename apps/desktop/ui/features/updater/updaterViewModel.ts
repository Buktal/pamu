/**
 * Pure view-model derivations for the desktop auto-updater UI (`AboutSettingsSection` and `UpdateStatusDialog`).
 * Centralizes manual-download-only classification, status summary tones/keys, confirmation copy resolution
 * via `classifyExitContinuationMode`, and primary/secondary footer action derivation.
 */

import type { DesktopUpdateState, HostInfo } from "@pamu/contracts";
import {
  classifyExitContinuationMode,
  type ExitContinuationMode,
} from "@/features/shell/lifecycle";
import type { TranslationKey } from "@/i18n";
import {
  formatDownloadProgressSummary,
  isUpdateDialogLocked,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
} from "./updaterFormat";
import type { PendingUpdateInstallConfirmation } from "./updaterStore";

export type AboutUpdateStatusSummaryModel =
  | {
      kind: "available";
      tone: "success";
      version: string;
      actionKind: "view_update" | "manual_download";
    }
  | {
      kind: "downloading";
      tone: "info";
      version: string;
      progressDetail: string | null;
    }
  | {
      kind: "downloaded";
      tone: "success";
      version: string;
    }
  | {
      kind: "checking";
      tone: "neutral";
      labelKey: "updater.statusChecking";
    }
  | {
      kind: "up_to_date";
      tone: "success";
      checkedAt: string | null;
    }
  | {
      kind: "settling";
      tone: "info";
      labelKey: "updater.statusPreparing" | "updater.statusInstalling";
    }
  | {
      kind: "disabled";
      tone: "neutral";
      labelKey:
        | "updater.statusDisabledDesktop"
        | "updater.statusDisabledPreview";
    }
  | { kind: "error" }
  | {
      kind: "idle";
      tone: "neutral";
      labelKey: "updater.statusIdle";
    };

export interface AboutUpdateViewModel {
  displayVersion: string;
  targetVersion: string;
  checkBusy: boolean;
  checkDisabled: boolean;
  isChecking: boolean;
  checkButtonLabelKey:
    | "updater.checkingAction"
    | "updater.retryCheckAction"
    | "updater.checkAction";
  showManualPackageGuidance: boolean;
  externalDownloadUrl: string;
  retryTarget: "dialog" | "check";
  statusSummary: AboutUpdateStatusSummaryModel;
}

export type UpdateDialogPrimaryActionModel =
  | { kind: "manual_download"; labelKey: "updater.manualDownloadAction" }
  | {
      kind: "install";
      labelKey:
        | "updater.retryInstallAction"
        | "updater.restartAndInstallAction";
    }
  | {
      kind: "download";
      labelKey: "updater.retryDownloadAction" | "updater.downloadAction";
    }
  | {
      kind: "check";
      labelKey: "updater.retryCheckAction" | "updater.checkAction";
    }
  | { kind: "none" };

export interface UpdateDialogViewModel {
  targetVersion: string | null;
  headerVersion: string;
  hostLocked: boolean;
  locked: boolean;
  confirmationMode: ExitContinuationMode;
  headerTone: "warning" | "info" | "brand";
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  bodyMode: "confirm_exit" | "settling" | "downloading" | "release_notes";
  showManualDownloadBanner: boolean;
  externalDownloadUrl: string;
  footerMode: "confirm_unsaved" | "confirm_active_work" | "standard";
  secondaryActionLabelKey:
    | "updater.backgroundDownloadAction"
    | "updater.laterAction";
  primaryAction: UpdateDialogPrimaryActionModel;
  settlingStatusKey: "updater.statusPreparing" | "updater.statusInstalling";
}

// Returns whether updates for the current package must be downloaded manually instead of installed in-app.
export function isManualDownloadOnly(state: DesktopUpdateState): boolean {
  if (state.inAppUpdateSupported) return false;
  return (
    state.packagingKind === "deb" ||
    state.availableVersion !== null ||
    state.status === "available"
  );
}

// Derives the inline status summary model displayed inside Settings -> About.
function deriveAboutStatusSummary(
  updateState: DesktopUpdateState,
  targetVersion: string,
  desktopHost: boolean,
): AboutUpdateStatusSummaryModel {
  if (updateState.status === "available") {
    return {
      kind: "available",
      tone: "success",
      version: targetVersion,
      actionKind: isManualDownloadOnly(updateState)
        ? "manual_download"
        : "view_update",
    };
  }
  if (updateState.status === "downloading") {
    const { detailLabel } = formatDownloadProgressSummary(
      updateState.downloadProgress,
    );
    return {
      kind: "downloading",
      tone: "info",
      version: targetVersion,
      progressDetail: detailLabel,
    };
  }
  if (updateState.status === "downloaded") {
    return {
      kind: "downloaded",
      tone: "success",
      version: targetVersion,
    };
  }
  if (updateState.status === "checking") {
    return {
      kind: "checking",
      tone: "neutral",
      labelKey: "updater.statusChecking",
    };
  }
  if (updateState.status === "up-to-date") {
    return {
      kind: "up_to_date",
      tone: "success",
      checkedAt: updateState.checkedAt,
    };
  }
  if (
    updateState.status === "preparing" ||
    updateState.status === "installing"
  ) {
    return {
      kind: "settling",
      tone: "info",
      labelKey:
        updateState.status === "preparing"
          ? "updater.statusPreparing"
          : "updater.statusInstalling",
    };
  }
  if (updateState.status === "disabled") {
    return {
      kind: "disabled",
      tone: "neutral",
      labelKey: desktopHost
        ? "updater.statusDisabledDesktop"
        : "updater.statusDisabledPreview",
    };
  }
  if (updateState.status === "error") {
    return { kind: "error" };
  }
  return {
    kind: "idle",
    tone: "neutral",
    labelKey: "updater.statusIdle",
  };
}

// Derives the complete Settings -> About updater view model from host info and updater state.
export function deriveAboutUpdateViewModel(params: {
  hostInfo: HostInfo;
  updateState: DesktopUpdateState;
  actionPending: boolean;
  desktopHost: boolean;
}): AboutUpdateViewModel {
  const { hostInfo, updateState, actionPending, desktopHost } = params;
  const displayVersion = updateState.currentVersion || hostInfo.version;
  const targetVersion =
    resolveTargetUpdateVersion(updateState) ?? updateState.currentVersion;
  const isChecking = updateState.status === "checking";
  const checkBusy =
    actionPending ||
    isChecking ||
    updateState.status === "downloading" ||
    updateState.status === "preparing" ||
    updateState.status === "installing";

  return {
    displayVersion,
    targetVersion,
    checkBusy,
    checkDisabled: checkBusy || updateState.status === "disabled",
    isChecking,
    checkButtonLabelKey: isChecking
      ? "updater.checkingAction"
      : updateState.status === "error"
        ? "updater.retryCheckAction"
        : "updater.checkAction",
    showManualPackageGuidance: isManualDownloadOnly(updateState),
    externalDownloadUrl: resolveExternalDownloadUrl(updateState),
    retryTarget:
      updateState.status === "available" || updateState.status === "downloaded"
        ? "dialog"
        : "check",
    statusSummary: deriveAboutStatusSummary(
      updateState,
      targetVersion,
      desktopHost,
    ),
  };
}

// Resolves localized dialog title and description keys for the active updater phase or exit confirmation mode.
function resolveUpdateDialogCopyKeys(
  state: DesktopUpdateState,
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null,
  confirmationMode: ExitContinuationMode,
): { titleKey: TranslationKey; descriptionKey: TranslationKey } {
  if (pendingInstallConfirmation) {
    if (confirmationMode === "unsaved_only") {
      return {
        titleKey: "updater.unsavedDialogTitleOnly",
        descriptionKey: "updater.unsavedDialogDescriptionOnly",
      };
    }
    if (confirmationMode === "combined") {
      return {
        titleKey: "updater.unsavedDialogTitleWithWork",
        descriptionKey: "updater.unsavedDialogDescriptionWithWork",
      };
    }
    return {
      titleKey: "updater.dialogTitleConfirmExit",
      descriptionKey: "updater.dialogDescriptionConfirmExit",
    };
  }

  switch (state.status) {
    case "downloading":
      return {
        titleKey: "updater.dialogTitleDownloading",
        descriptionKey: "updater.dialogDescriptionDownloading",
      };
    case "downloaded":
      return {
        titleKey: "updater.dialogTitleDownloaded",
        descriptionKey: "updater.dialogDescriptionDownloaded",
      };
    case "preparing":
      return {
        titleKey: "updater.dialogTitlePreparing",
        descriptionKey: "updater.dialogDescriptionPreparing",
      };
    case "installing":
      return {
        titleKey: "updater.dialogTitleInstalling",
        descriptionKey: "updater.dialogDescriptionInstalling",
      };
    case "error":
      return {
        titleKey: "updater.dialogTitleError",
        descriptionKey: "updater.errorFallbackMessage",
      };
    case "available":
      return {
        titleKey: "updater.dialogTitleAvailable",
        descriptionKey: "updater.dialogDescriptionAvailable",
      };
    default:
      return {
        titleKey: "updater.dialogTitleIdle",
        descriptionKey: "updater.statusUpToDate",
      };
  }
}

// Derives the primary footer CTA for the non-confirmation update status dialog.
function deriveUpdateDialogPrimaryAction(
  state: DesktopUpdateState,
  showManualDownloadBanner: boolean,
): UpdateDialogPrimaryActionModel {
  if (showManualDownloadBanner) {
    return {
      kind: "manual_download",
      labelKey: "updater.manualDownloadAction",
    };
  }
  if (state.status === "downloaded") {
    return {
      kind: "install",
      labelKey:
        state.errorContext === "install" && state.canRetry
          ? "updater.retryInstallAction"
          : "updater.restartAndInstallAction",
    };
  }
  if (state.status === "available") {
    const isRetry =
      state.canRetry &&
      (state.errorContext === "download" || state.errorContext === "verify");
    return {
      kind: "download",
      labelKey: isRetry
        ? "updater.retryDownloadAction"
        : "updater.downloadAction",
    };
  }
  if (
    state.status === "error" ||
    state.status === "idle" ||
    state.status === "up-to-date"
  ) {
    return {
      kind: "check",
      labelKey:
        state.status === "error"
          ? "updater.retryCheckAction"
          : "updater.checkAction",
    };
  }
  return { kind: "none" };
}

// Derives the complete UpdateStatusDialog view model across lifecycle phases and safe-exit confirmations.
export function deriveUpdateDialogViewModel(params: {
  state: DesktopUpdateState;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  savingUnsaved?: boolean;
}): UpdateDialogViewModel {
  const { state, pendingInstallConfirmation, savingUnsaved = false } = params;
  const targetVersion = resolveTargetUpdateVersion(state);
  const hostLocked = isUpdateDialogLocked(state.status);
  const locked = hostLocked || savingUnsaved;
  const confirmationMode = classifyExitContinuationMode(
    pendingInstallConfirmation,
  );
  const { titleKey, descriptionKey } = resolveUpdateDialogCopyKeys(
    state,
    pendingInstallConfirmation,
    confirmationMode,
  );
  const showManualDownloadBanner =
    isManualDownloadOnly(state) &&
    (state.availableVersion !== null || state.status === "available");

  const footerMode = pendingInstallConfirmation
    ? confirmationMode === "unsaved_only" || confirmationMode === "combined"
      ? "confirm_unsaved"
      : "confirm_active_work"
    : "standard";

  return {
    targetVersion,
    headerVersion: targetVersion ?? state.currentVersion,
    hostLocked,
    locked,
    confirmationMode,
    headerTone: pendingInstallConfirmation
      ? "warning"
      : hostLocked
        ? "info"
        : "brand",
    titleKey,
    descriptionKey,
    bodyMode: pendingInstallConfirmation
      ? "confirm_exit"
      : hostLocked
        ? "settling"
        : state.status === "downloading"
          ? "downloading"
          : "release_notes",
    showManualDownloadBanner,
    externalDownloadUrl: resolveExternalDownloadUrl(state),
    footerMode,
    secondaryActionLabelKey:
      state.status === "downloading"
        ? "updater.backgroundDownloadAction"
        : "updater.laterAction",
    primaryAction: deriveUpdateDialogPrimaryAction(
      state,
      showManualDownloadBanner,
    ),
    settlingStatusKey:
      state.status === "preparing"
        ? "updater.statusPreparing"
        : "updater.statusInstalling",
  };
}
