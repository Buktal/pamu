/**
 * Confirmation modal for external OS `pamu://` deep links (`workspace/open` and `new-thread`).
 * Pins initial keyboard focus strictly to Cancel, resets focus back to Cancel whenever advancing
 * to the next queued deep link (`pending.seq`), and blocks accidental global Enter confirmation.
 */

import type { TFunction } from "i18next";
import { FolderOpen, MessageSquarePlus } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  CONFIRM_DEFAULT_FOCUS_ATTR,
  ConfirmDialog,
  ConfirmDialogBody,
} from "@/components/ConfirmDialog";
import {
  type DeepLinkConfirmationItem,
  useDeepLinkStore,
  useResetDeepLinkCancelFocus,
} from "./deepLinkStore";

// Allows Enter on any focused native button while blocking Enter on non-button dialog elements.
export function handleDeepLinkDialogKeyDown(event: {
  key: string;
  target: EventTarget | null;
  preventDefault: () => void;
}): boolean {
  if (event.key !== "Enter") return false;
  const el = event.target as { tagName?: string } | null;
  if (el?.tagName?.toUpperCase() === "BUTTON") {
    return false;
  }
  event.preventDefault();
  return true;
}

// Resolves localized title, description, confirm CTA label, and icon for one deep-link confirmation item.
function resolveDeepLinkConfirmCopy(
  item: DeepLinkConfirmationItem,
  t: TFunction,
): {
  icon: ReactNode;
  title: string;
  description: string;
  confirmLabel: string;
} {
  const isWorkspaceOpen = item.kind === "workspace_open";
  return {
    icon: isWorkspaceOpen ? <FolderOpen /> : <MessageSquarePlus />,
    title: isWorkspaceOpen
      ? t("deepLink.workspaceOpenTitle")
      : t("deepLink.newThreadTitle"),
    description: isWorkspaceOpen
      ? t("deepLink.workspaceOpenDescription")
      : t("deepLink.newThreadDescription"),
    confirmLabel: isWorkspaceOpen
      ? t("deepLink.workspaceOpenConfirm")
      : t("deepLink.newThreadConfirm"),
  };
}

// Renders the shared Cancel-first action footer used by both the modal dialog and standalone test body.
function DeepLinkConfirmFooter({
  busy,
  confirmLabel,
  cancelButtonRef,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  confirmLabel: string;
  cancelButtonRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <Button
        ref={cancelButtonRef}
        type="button"
        variant="outline"
        disabled={busy}
        data-testid="deep-link-confirm-cancel"
        data-deep-link-action="cancel"
        {...{ [CONFIRM_DEFAULT_FOCUS_ATTR]: "true" }}
        onClick={onCancel}
      >
        {t("deepLink.cancel")}
      </Button>
      <Button
        type="button"
        variant="default"
        disabled={busy}
        data-testid="deep-link-confirm-accept"
        data-deep-link-action="confirm"
        onClick={onConfirm}
      >
        {confirmLabel}
      </Button>
    </>
  );
}

// Renders the sanitized path and optional truncated prompt preview inside a single neutral recessed container.
function DeepLinkConfirmationDetails({
  item,
}: {
  item: DeepLinkConfirmationItem;
}) {
  const { t } = useTranslation();

  if (item.kind === "workspace_open") {
    return (
      <div className="flex flex-col gap-1.5 rounded-lg bg-surface-recessed px-3.5 py-2.5">
        {item.existingWorkspaceName ? (
          <div className="text-sm font-medium text-foreground">
            {item.existingWorkspaceName}
          </div>
        ) : null}
        <div
          data-testid="deep-link-workspace-path"
          className="max-h-28 overflow-auto font-mono text-sm break-words [overflow-wrap:anywhere] text-foreground select-all"
        >
          {item.path}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-lg bg-surface-recessed px-3.5 py-2.5">
      <div className="flex flex-col gap-0.5">
        {item.workspaceName ? (
          <div className="text-sm font-medium text-foreground">
            {item.workspaceName}
          </div>
        ) : null}
        <div
          data-testid="deep-link-workspace-path"
          className="max-h-20 overflow-auto font-mono text-sm break-words [overflow-wrap:anywhere] text-muted-foreground select-all"
        >
          {item.workspacePath}
        </div>
      </div>
      {item.promptPreview.length > 0 ? (
        <div className="border-t border-border-subtle pt-2">
          <div
            data-testid="deep-link-prompt-preview"
            className="text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground"
          >
            {item.promptPreview}
          </div>
          {item.promptTruncated ? (
            <p
              data-testid="deep-link-prompt-truncated"
              className="mt-1 text-xs text-muted-foreground"
            >
              {t("deepLink.promptPreviewTruncated")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface DeepLinkConfirmDialogBodyProps {
  item: DeepLinkConfirmationItem;
  busy?: boolean;
  cancelButtonRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

// Pure confirmation body rendering localized copy, sanitized target details, and Cancel-first footer.
export function DeepLinkConfirmDialogBody({
  item,
  busy = false,
  cancelButtonRef,
  onCancel,
  onConfirm,
}: DeepLinkConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const copy = resolveDeepLinkConfirmCopy(item, t);

  return (
    <ConfirmDialogBody
      tone="info"
      busy={busy}
      icon={copy.icon}
      title={copy.title}
      description={copy.description}
      footer={
        <DeepLinkConfirmFooter
          busy={busy}
          confirmLabel={copy.confirmLabel}
          cancelButtonRef={cancelButtonRef}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      }
    >
      <DeepLinkConfirmationDetails item={item} />
    </ConfirmDialogBody>
  );
}

// Connected shell-level confirmation dialog consuming `useDeepLinkStore` with Cancel-first focus reset.
export function DeepLinkConfirmDialog() {
  const { t } = useTranslation();
  const pending = useDeepLinkStore((state) => state.pending);
  const busy = useDeepLinkStore((state) => state.busy);
  const respond = useDeepLinkStore((state) => state.respond);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  useResetDeepLinkCancelFocus(pending?.seq ?? null, cancelButtonRef);

  if (!pending) return null;

  const copy = resolveDeepLinkConfirmCopy(pending, t);

  return (
    <ConfirmDialog
      open
      locked={busy}
      busy={busy}
      tone="info"
      icon={copy.icon}
      title={copy.title}
      description={copy.description}
      contentTestId="deep-link-confirm-dialog"
      initialFocus={cancelButtonRef}
      onContentKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        handleDeepLinkDialogKeyDown(event);
      }}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          respond(false);
        }
      }}
      footer={
        <DeepLinkConfirmFooter
          busy={busy}
          confirmLabel={copy.confirmLabel}
          cancelButtonRef={cancelButtonRef}
          onCancel={() => respond(false)}
          onConfirm={() => respond(true)}
        />
      }
    >
      <DeepLinkConfirmationDetails item={pending} />
    </ConfirmDialog>
  );
}
