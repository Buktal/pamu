/**
 * Flat configuration dialog for viewing repository-defined scripts and editing
 * local SQLite workspace script overrides without modifying Git-tracked files.
 */
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type {
  ResolvedWorkspaceScript,
  WorkspaceScriptDefinition,
  WorkspaceScriptRunMode,
} from "@pamu/contracts";
import { Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Input } from "@/components/ui/input";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useWorkspaceScriptsStore } from "./workspaceScriptsStore";

interface LocalScriptDraft {
  rowKey: string;
  id: string;
  name: string;
  command: string;
  cwd: string;
  runMode: WorkspaceScriptRunMode;
}

let nextDraftRowSeq = 0;

// Allocates a stable React list key for editable local script draft rows.
function allocateDraftRowKey(): string {
  nextDraftRowSeq += 1;
  return `draft-row-${nextDraftRowSeq}`;
}

// Generates a stable slug identifier from a display name when adding a local script.
function slugifyScriptId(name: string, index: number): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || `script-${index + 1}`;
}

// Builds unique `WorkspaceScriptDefinition[]` from non-empty draft rows, or returns null if invalid.
function buildValidatedDefinitions(
  drafts: readonly LocalScriptDraft[],
): WorkspaceScriptDefinition[] | null {
  const usedIds = new Set<string>();
  const definitions: WorkspaceScriptDefinition[] = [];
  for (let i = 0; i < drafts.length; i += 1) {
    const draft = drafts[i];
    if (!draft) continue;
    const name = draft.name.trim();
    const command = draft.command.trim();
    if (!name || !command) return null;
    let id = draft.id.trim() || slugifyScriptId(name, i);
    while (usedIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    usedIds.add(id);
    const cwd = draft.cwd.trim();
    definitions.push({
      id,
      name,
      command,
      cwd: cwd || null,
      runMode: draft.runMode,
    });
  }
  return definitions;
}

// Renders one editable flat row for a local workspace script override.
function LocalScriptEditorRow({
  draft,
  index,
  onChange,
  onDelete,
}: {
  draft: LocalScriptDraft;
  index: number;
  onChange: (index: number, patch: Partial<LocalScriptDraft>) => void;
  onDelete: (index: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid={`local-script-row-${index}`}
      className="flex flex-col gap-2 rounded-lg border border-border bg-surface-recessed/50 p-3"
    >
      <div className="flex items-center gap-2">
        <Input
          value={draft.name}
          onChange={(event) => onChange(index, { name: event.target.value })}
          placeholder={t("workspaceScripts.namePlaceholder")}
          aria-label={t("workspaceScripts.nameLabel")}
          data-testid={`local-script-name-${index}`}
          className="h-8 flex-1 text-sm"
        />
        <SegmentedControl<WorkspaceScriptRunMode>
          value={draft.runMode}
          onValueChange={(runMode) => onChange(index, { runMode })}
          ariaLabel={t("workspaceScripts.runModeLabel")}
          size="xs"
          options={[
            { value: "nonconcurrent", label: "Single" },
            { value: "concurrent", label: "Multi" },
          ]}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("workspaceScripts.deleteScriptAria")}
          data-testid={`local-script-delete-${index}`}
          onClick={() => onDelete(index)}
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Input
          value={draft.command}
          onChange={(event) => onChange(index, { command: event.target.value })}
          placeholder={t("workspaceScripts.commandPlaceholder")}
          aria-label={t("workspaceScripts.commandLabel")}
          data-testid={`local-script-command-${index}`}
          className="h-8 font-mono text-xs sm:col-span-2"
        />
        <Input
          value={draft.cwd}
          onChange={(event) => onChange(index, { cwd: event.target.value })}
          placeholder={t("workspaceScripts.cwdPlaceholder")}
          aria-label={t("workspaceScripts.cwdLabel")}
          data-testid={`local-script-cwd-${index}`}
          className="h-8 font-mono text-xs"
        />
      </div>
    </div>
  );
}

// Flat modal dialog for managing local workspace script overrides and inspecting repository scripts.
export function WorkspaceScriptsConfigureDialog() {
  const { t } = useTranslation();
  const open = useWorkspaceScriptsStore((state) => state.configureOpen);
  const workspaceId = useWorkspaceScriptsStore(
    (state) => state.configureWorkspaceId,
  );
  const workspaceName = useWorkspaceScriptsStore(
    (state) => state.configureWorkspaceName,
  );
  const worktreePath = useWorkspaceScriptsStore(
    (state) => state.configureWorktreePath,
  );
  const savingLocal = useWorkspaceScriptsStore((state) => state.savingLocal);
  const closeConfigureDialog = useWorkspaceScriptsStore(
    (state) => state.closeConfigureDialog,
  );
  const saveLocalScripts = useWorkspaceScriptsStore(
    (state) => state.saveLocalScripts,
  );
  const rootKey = workspaceId
    ? buildExecutionRootKey(workspaceId, worktreePath)
    : null;
  const snapshot = useWorkspaceScriptsStore((state) =>
    rootKey ? (state.snapshotsByRoot[rootKey] ?? null) : null,
  );

  const [drafts, setDrafts] = useState<LocalScriptDraft[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !snapshot) return;
    const localRows = snapshot.scripts
      .filter((script) => script.source === "local")
      .map((script) => ({
        rowKey: `existing-${script.id}`,
        id: script.id,
        name: script.name,
        command: script.command,
        cwd: script.cwd ?? "",
        runMode: script.runMode,
      }));
    setDrafts(localRows);
    setValidationError(null);
  }, [open, snapshot]);

  const repoScripts: readonly ResolvedWorkspaceScript[] =
    snapshot?.scripts.filter((script) => script.source === "repo") ?? [];

  const handleSave = async () => {
    if (!workspaceId) return;
    const definitions = buildValidatedDefinitions(drafts);
    if (!definitions) {
      setValidationError(t("workspaceScripts.validationRequired"));
      return;
    }
    setValidationError(null);
    await saveLocalScripts(workspaceId, worktreePath, definitions);
  };

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) closeConfigureDialog();
      }}
    >
      <AppDialogContent
        data-testid="workspace-scripts-configure-dialog"
        className="flex max-h-[80vh] max-w-xl flex-col gap-0 p-0"
      >
        <AppDialogHeader flush>
          <AppDialogTitle>
            {t("workspaceScripts.configureTitle")}
          </AppDialogTitle>
          <AppDialogDescription>
            {t("workspaceScripts.configureDescription", {
              workspace: workspaceName ?? "",
            })}
          </AppDialogDescription>
        </AppDialogHeader>

        <AppDialogBody className="flex flex-col gap-4 px-5 py-4">
          {repoScripts.length > 0 && (
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t("workspaceScripts.repoSectionTitle")}
              </h3>
              <div className="flex flex-col gap-1.5">
                {repoScripts.map((script) => (
                  <div
                    key={script.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">
                        {script.name}
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {script.command}
                      </div>
                    </div>
                    <span className="shrink-0 rounded-md bg-surface-recessed px-1.5 py-0.5 text-xs text-muted-foreground">
                      {t("workspaceScripts.sourceRepo")}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t("workspaceScripts.localSectionTitle")}
              </h3>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="workspace-scripts-add-button"
                onClick={() =>
                  setDrafts((prev) => [
                    ...prev,
                    {
                      rowKey: allocateDraftRowKey(),
                      id: "",
                      name: "",
                      command: "",
                      cwd: "",
                      runMode: "nonconcurrent",
                    },
                  ])
                }
              >
                <Plus className="size-3.5" />
                {t("workspaceScripts.addScriptAction")}
              </Button>
            </div>
            {drafts.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-sm text-muted-foreground">
                {t("workspaceScripts.localEmpty")}
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {drafts.map((draft, index) => (
                  <LocalScriptEditorRow
                    key={draft.rowKey}
                    draft={draft}
                    index={index}
                    onChange={(idx, patch) =>
                      setDrafts((prev) =>
                        prev.map((row, rowIdx) =>
                          rowIdx === idx ? { ...row, ...patch } : row,
                        ),
                      )
                    }
                    onDelete={(idx) =>
                      setDrafts((prev) =>
                        prev.filter((_, rowIdx) => rowIdx !== idx),
                      )
                    }
                  />
                ))}
              </div>
            )}
            {validationError && (
              <p className="text-sm text-destructive">{validationError}</p>
            )}
          </section>
        </AppDialogBody>

        <AppDialogFooter className="border-t border-border px-5 py-3.5">
          <Button
            type="button"
            variant="outline"
            onClick={closeConfigureDialog}
          >
            {t("workspaceScripts.cancelAction")}
          </Button>
          <Button
            type="button"
            variant="default"
            disabled={savingLocal}
            data-testid="workspace-scripts-save-button"
            onClick={() => void handleSave()}
          >
            {savingLocal
              ? t("workspaceScripts.savingAction")
              : t("workspaceScripts.saveAction")}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </DialogPrimitive.Root>
  );
}
