/**
 * Layer 1 untrusted-workspace confirmation modal ("Trust this folder?").
 * Displays the full physical path in a scrollable monospace container, explains read/write
 * boundaries, pins initial keyboard focus on Cancel, blocks global Enter confirmation, and
 * resolves `false` on Cancel, Escape, Close, or backdrop click.
 */
import { ShieldAlert } from "lucide-react";
import { type KeyboardEvent, type RefObject, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useModalScope } from "@/state";
import { useFolderTrustStore } from "./folderTrustStore";

export interface FolderTrustDialogBodyProps {
  folderPath: string;
  cancelButtonRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

// Blocks global Enter confirmation so pressing Enter outside an explicit action button never confirms.
export function handleFolderTrustKeyDown(event: {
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
  const action = el?.getAttribute?.("data-folder-trust-action");
  if (isButton && (action === "cancel" || action === "confirm")) {
    return false;
  }
  event.preventDefault();
  return true;
}

// Pure dialog body rendering the full physical path, permission boundary copy, and Cancel-first actions.
export function FolderTrustDialogBody({
  folderPath,
  cancelButtonRef,
  onCancel,
  onConfirm,
}: FolderTrustDialogBodyProps) {
  const { t } = useTranslation();

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-surface text-warning-surface-foreground">
            <ShieldAlert className="size-4" aria-hidden="true" />
          </span>
          <DialogTitle>{t("extensions.folderTrust.title")}</DialogTitle>
        </div>
        <DialogDescription>
          {t("extensions.folderTrust.description")}
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-2">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("extensions.folderTrust.pathLabel")}
        </span>
        <div
          data-testid="folder-trust-path"
          className="max-h-24 overflow-auto rounded-md border border-border-subtle bg-surface px-3 py-2 font-mono text-ui-xs break-all text-foreground select-all"
        >
          {folderPath}
        </div>
        <p className="text-ui-xs leading-relaxed text-muted-foreground">
          {t("extensions.folderTrust.boundaryNote")}
        </p>
      </div>

      <DialogFooter>
        <Button
          ref={cancelButtonRef}
          type="button"
          variant="outline"
          autoFocus
          data-testid="folder-trust-cancel"
          data-default-focus="true"
          data-folder-trust-action="cancel"
          onClick={onCancel}
        >
          {t("extensions.folderTrust.cancel")}
        </Button>
        <Button
          type="button"
          variant="default"
          data-testid="folder-trust-confirm"
          data-folder-trust-action="confirm"
          onClick={onConfirm}
        >
          {t("extensions.folderTrust.confirm")}
        </Button>
      </DialogFooter>
    </>
  );
}

// Connected shell-level dialog host consuming `useFolderTrustStore`.
export function FolderTrustDialog() {
  const pending = useFolderTrustStore((state) => state.pending);
  const respond = useFolderTrustStore((state) => state.respond);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  useModalScope("folder-trust", Boolean(pending));

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) {
          respond(false);
        }
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        initialFocus={cancelButtonRef}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          handleFolderTrustKeyDown(event);
        }}
      >
        {pending && (
          <FolderTrustDialogBody
            folderPath={pending.path}
            cancelButtonRef={cancelButtonRef}
            onCancel={() => respond(false)}
            onConfirm={() => respond(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
