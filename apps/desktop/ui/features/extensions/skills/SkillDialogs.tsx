/**
 * Structured inspection, conflict confirmation, and OS Trash uninstall confirmation dialogs
 * for Settings -> Skills following DESIGN.md modal composition and default-Cancel focus rules.
 */
import type {
  SkillConflictEntry,
  SkillEntry,
  SkillManageScope,
} from "@pamu/contracts";
import { AlertTriangle, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import {
  ExtensionDetailField,
  ExtensionDetailPathField,
} from "@/features/extensions/ExtensionDetailParts";
import {
  type OpenExtensionFileTarget,
  resolveExtensionFileTarget,
} from "@/features/extensions/extensionFileOpener";
import { providerDisplayLabel } from "@/lib/providerDescriptors";

export type PendingSkillConflict =
  | {
      kind: "import";
      sourcePath: string;
      scope: SkillManageScope;
      workspaceId: string | null;
      skillName: string;
      conflicts: readonly SkillConflictEntry[];
    }
  | {
      kind: "remote";
      source: string;
      gitRef: string | null;
      subpath: string | null;
      skillId: string | null;
      scope: SkillManageScope;
      workspaceId: string | null;
      skillName: string;
      conflicts: readonly SkillConflictEntry[];
    }
  | {
      kind: "sync";
      skillSlug: string;
      scope: SkillManageScope;
      workspaceId: string | null;
      skillName: string;
      conflicts: readonly SkillConflictEntry[];
    }
  | {
      kind: "uninstall";
      skillSlug: string;
      scope: SkillManageScope;
      workspaceId: string | null;
      skillName: string;
      conflicts: readonly SkillConflictEntry[];
    };

// Renders a flat hairline-divided list of conflicting skill paths directly on the popover surface.
function SkillConflictList({
  conflicts,
}: {
  conflicts: readonly SkillConflictEntry[];
}) {
  const { t } = useTranslation();
  return (
    <ul
      data-testid="skill-conflict-list"
      className="divide-y divide-border-subtle border-y border-border-subtle"
    >
      {conflicts.map((item) => {
        const locationLabel = item.providerId
          ? providerDisplayLabel(item.providerId)
          : t("extensions.skills.conflictDialog.canonicalLocation");
        const reasonLabel =
          item.reason === "locally_modified"
            ? t("extensions.skills.conflictDialog.reasonLocallyModified")
            : t("extensions.skills.conflictDialog.reasonUnmanaged");
        return (
          <li
            key={`${item.providerId ?? "ssot"}:${item.displayPath}`}
            className="flex flex-col gap-0.5 py-2.5"
          >
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-medium text-foreground">
                {locationLabel}
              </span>
              <span className="text-muted-foreground">{reasonLabel}</span>
            </div>
            <span className="break-all font-mono text-xs text-subtle-foreground">
              {item.displayPath}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// Structured detail dialog inspecting one skill's metadata, path, and conditional sync conflicts.
export function SkillDetailDialog({
  skill,
  disabled,
  busy = false,
  onClose,
  onOpenFile,
  onSyncSkill,
}: {
  skill: SkillEntry | null;
  disabled: boolean;
  busy?: boolean;
  onClose: () => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
  onSyncSkill?: (skill: SkillEntry) => void;
}) {
  const { t } = useTranslation();
  const openTarget = skill
    ? resolveExtensionFileTarget({
        scope: skill.scope,
        workspaceId: skill.workspaceId,
        relativePath: skill.relativePath,
        displayPath: skill.displayPath,
      })
    : null;
  const statusText = skill
    ? skill.shadowedByWorkspace
      ? t("extensions.shadowedByWorkspace")
      : disabled
        ? t("extensions.detail.disabled")
        : t("extensions.detail.enabled")
    : "";

  return (
    <Dialog
      open={skill !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[min(80vh,640px)] max-w-xl flex-col gap-0 overflow-hidden p-0">
        {skill && (
          <>
            <AppDialogHeader flush>
              <AppDialogTitle className="truncate">{skill.name}</AppDialogTitle>
            </AppDialogHeader>

            <AppDialogBody className="space-y-5 px-5 py-4 [scrollbar-gutter:auto]">
              {skill.syncConflicts.length > 0 && (
                <StatusAlert
                  tone="warning"
                  density="compact"
                  icon={<AlertTriangle />}
                  title={t("extensions.skills.syncConflictDetailTitle")}
                  description={t(
                    "extensions.skills.syncConflictDetailDescription",
                  )}
                  action={
                    onSyncSkill ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        data-testid="skill-detail-resolve-conflict-btn"
                        onClick={() => {
                          onClose();
                          onSyncSkill(skill);
                        }}
                      >
                        <RefreshCw data-icon="inline-start" />
                        {t("extensions.skills.resolveSyncConflict")}
                      </Button>
                    ) : undefined
                  }
                />
              )}

              <div className="space-y-1.5">
                <div className="text-sm font-medium text-foreground">
                  {t("extensions.detail.description")}
                </div>
                <p className="m-0 whitespace-pre-wrap text-base leading-relaxed text-muted-foreground">
                  {skill.description || t("extensions.skills.noDescription")}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-x-6 gap-y-3.5">
                <ExtensionDetailField
                  label={t("extensions.detail.scope")}
                  value={t(`extensions.scopeBadge.${skill.scope}`)}
                />
                <ExtensionDetailField
                  label={t("extensions.detail.status")}
                  value={statusText}
                />
                {skill.recognizedBy.length > 0 && (
                  <ExtensionDetailField
                    label={t("extensions.detail.recognizedBy")}
                    value={skill.recognizedBy
                      .map(providerDisplayLabel)
                      .join(", ")}
                  />
                )}
                <ExtensionDetailField
                  label={t("extensions.detail.source")}
                  value={skill.sourceLabel}
                  mono
                />
                {skill.displayPath && (
                  <ExtensionDetailPathField
                    label={t("extensions.detail.path")}
                    displayPath={skill.displayPath}
                    openTarget={openTarget}
                    onOpenFile={onOpenFile}
                  />
                )}
              </div>
            </AppDialogBody>
          </>
        )}
      </AppDialogContent>
    </Dialog>
  );
}

// Explicit conflict-resolution modal refusing silent overwrites or deletions until confirmed.
export function SkillConflictDialog({
  conflict,
  busy = false,
  onClose,
  onConfirm,
}: {
  conflict: PendingSkillConflict | null;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const isUninstall = conflict?.kind === "uninstall";
  const isImportLike =
    conflict?.kind === "import" || conflict?.kind === "remote";
  const title = !conflict
    ? ""
    : isImportLike
      ? t("extensions.skills.conflictDialog.importTitle")
      : conflict.kind === "sync"
        ? t("extensions.skills.conflictDialog.syncTitle")
        : t("extensions.skills.conflictDialog.uninstallTitle");
  const description = !conflict
    ? ""
    : isImportLike
      ? t("extensions.skills.conflictDialog.importDescription", {
          name: conflict.skillName,
        })
      : conflict.kind === "sync"
        ? t("extensions.skills.conflictDialog.syncDescription", {
            name: conflict.skillName,
          })
        : t("extensions.skills.conflictDialog.uninstallDescription", {
            name: conflict.skillName,
          });
  const confirmLabel = !conflict
    ? ""
    : isImportLike
      ? t("extensions.skills.conflictDialog.confirmImport")
      : conflict.kind === "sync"
        ? t("extensions.skills.conflictDialog.confirmSync")
        : t("extensions.skills.conflictDialog.confirmUninstall");

  return (
    <ConfirmDialog
      open={conflict !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      busy={busy}
      tone={isUninstall ? "destructive" : "warning"}
      contentTestId="skill-conflict-dialog"
      title={title}
      description={description}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid="skill-conflict-cancel-btn"
            onClick={onClose}
          >
            {t("extensions.skills.conflictDialog.cancel")}
          </Button>
          <Button
            type="button"
            variant={isUninstall ? "destructive" : "default"}
            size="lg"
            disabled={busy}
            data-testid="skill-conflict-confirm-btn"
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {conflict && <SkillConflictList conflicts={conflict.conflicts} />}
    </ConfirmDialog>
  );
}

// Confirmation modal explaining managed cleanup and OS Trash move before uninstalling a skill.
export function SkillUninstallDialog({
  skill,
  busy = false,
  onClose,
  onConfirm,
}: {
  skill: SkillEntry | null;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const showUnmanagedNotice = Boolean(skill && !skill.managedByPamu);
  const hasConflicts = Boolean(skill && skill.syncConflicts.length > 0);
  return (
    <ConfirmDialog
      open={skill !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      busy={busy}
      tone="destructive"
      icon={<Trash2 />}
      contentTestId="skill-uninstall-dialog"
      title={t("extensions.skills.uninstallDialog.title")}
      description={
        skill
          ? t("extensions.skills.uninstallDialog.description", {
              name: skill.name,
            })
          : ""
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid="skill-uninstall-cancel-btn"
            onClick={onClose}
          >
            {t("extensions.skills.conflictDialog.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="lg"
            disabled={busy}
            data-testid="skill-uninstall-confirm-btn"
            onClick={onConfirm}
          >
            {t("extensions.skills.uninstallDialog.confirm")}
          </Button>
        </>
      }
    >
      {(showUnmanagedNotice || hasConflicts) && (
        <div className="space-y-3">
          {showUnmanagedNotice && (
            <p
              data-testid="skill-uninstall-unmanaged-warning"
              className="m-0 rounded-lg bg-surface-recessed px-3 py-2 text-sm text-muted-foreground"
            >
              {t("extensions.skills.uninstallDialog.unmanagedNotice")}
            </p>
          )}
          {skill && skill.syncConflicts.length > 0 && (
            <SkillConflictList conflicts={skill.syncConflicts} />
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}
