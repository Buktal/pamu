/**
 * Layer 1 untrusted-workspace confirmation modal ("Trust this workspace?").
 * Displays the full physical path in a scrollable monospace container, explains read/write
 * boundaries, pins initial keyboard focus on Cancel, blocks global Enter confirmation, and
 * resolves `false` on Cancel, Escape, Close, or backdrop click.
 */
import { ShieldAlert } from "lucide-react";
import { type KeyboardEvent, type RefObject, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CONFIRM_DEFAULT_FOCUS_ATTR } from "@/components/ConfirmDialog";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogTitle,
} from "@/components/Overlays";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { useWorkspaceTrustStore } from "./workspaceTrustStore";

export interface WorkspaceTrustDialogBodyProps {
  workspacePath: string;
  cancelButtonRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

// Blocks global Enter confirmation so pressing Enter outside an explicit action button never confirms.
export function handleWorkspaceTrustKeyDown(event: {
  key: string;
  target: EventTarget | null;
  preventDefault: () => void;
}): boolean {
  if (event.key !== "Enter") return false;
  const el = event.target as {
    tagName?: string;
    getAttribute?: (name: string) => string | null;
  } | null;
  const isButton = el?.tagName?.toUpperCase() === "BUTTON";
  const action = el?.getAttribute?.("data-workspace-trust-action");
  if (isButton && (action === "cancel" || action === "confirm")) {
    return false;
  }
  event.preventDefault();
  return true;
}

// Pure dialog body rendering the full physical path, permission boundary copy, and Cancel-first actions.
export function WorkspaceTrustDialogBody({
  workspacePath,
  cancelButtonRef,
  onCancel,
  onConfirm,
}: WorkspaceTrustDialogBodyProps) {
  const { t } = useTranslation();

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2 pr-9">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-surface text-warning-surface-foreground">
            <ShieldAlert className="size-4" aria-hidden="true" />
          </span>
          <AppDialogTitle>
            {t("extensions.workspaceTrust.title")}
          </AppDialogTitle>
        </div>
        <AppDialogDescription>
          {t("extensions.workspaceTrust.description")}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {t("extensions.workspaceTrust.pathLabel")}
        </span>
        <div
          data-testid="workspace-trust-path"
          className="max-h-24 overflow-auto rounded-md border border-border-subtle bg-surface px-3 py-2 font-mono text-xs break-words [overflow-wrap:anywhere] text-foreground select-all"
        >
          {workspacePath}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("extensions.workspaceTrust.boundaryNote")}
        </p>
      </div>

      <AppDialogFooter>
        <Button
          ref={cancelButtonRef}
          type="button"
          variant="outline"
          data-testid="workspace-trust-cancel"
          {...{ [CONFIRM_DEFAULT_FOCUS_ATTR]: "true" }}
          data-workspace-trust-action="cancel"
          onClick={onCancel}
        >
          {t("extensions.workspaceTrust.cancel")}
        </Button>
        <Button
          type="button"
          variant="default"
          data-testid="workspace-trust-confirm"
          data-workspace-trust-action="confirm"
          onClick={onConfirm}
        >
          {t("extensions.workspaceTrust.confirm")}
        </Button>
      </AppDialogFooter>
    </>
  );
}

// Connected shell-level dialog host consuming `useWorkspaceTrustStore`.
export function WorkspaceTrustDialog() {
  const pending = useWorkspaceTrustStore((state) => state.pending);
  const respond = useWorkspaceTrustStore((state) => state.respond);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) {
          respond(false);
        }
      }}
    >
      <AppDialogContent
        className="sm:max-w-md"
        initialFocus={cancelButtonRef}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          handleWorkspaceTrustKeyDown(event);
        }}
      >
        {pending && (
          <WorkspaceTrustDialogBody
            workspacePath={pending.path}
            cancelButtonRef={cancelButtonRef}
            onCancel={() => respond(false)}
            onConfirm={() => respond(true)}
          />
        )}
      </AppDialogContent>
    </Dialog>
  );
}
