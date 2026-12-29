/**
 * Pure action-descriptor builders for assistant deliverable preview cards.
 * Keeps JSX rendering thin while sharing primary/menu/context-menu behavior across card variants.
 */
import type { HostPlatform } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { openExternalUrl } from "@/agent/shell";
import {
  type MarkdownWorkspaceContextValue,
  openWorkspaceHtmlInBrowser,
  openWorkspaceLinkTarget,
  openWorkspaceTargetExternal,
  revealWorkspaceTargetInFileManager,
} from "@/components/markdown";
import { writeClipboardText } from "@/lib/clipboard";
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import { appToast, useLayoutStore } from "@/state";
import type { PreviewCardCandidate } from "./assistantPreviewCardModel";

export type PreviewCardActionIconKind =
  "globe" | "code" | "panel" | "external" | "folder" | "copy";

export interface PreviewCardActionDescriptor {
  id: string;
  label: string;
  iconKind: PreviewCardActionIconKind;
  separatorBefore?: boolean;
  onSelect: () => void;
}

// Builds a minimal `WorkspaceMarkdownTarget` payload for reusing shared link openers.
function toFileTarget(
  relativePath: string,
  title: string,
): WorkspaceMarkdownTarget {
  return {
    relativePath,
    basename: title,
    explicitDirectory: false,
  };
}

// Builds browser, system-open, and copy actions for a localhost preview card.
function buildLocalhostCardActions(
  card: Extract<PreviewCardCandidate, { kind: "localhost" }>,
  t: TFunction,
): { primaryAction: () => void; items: PreviewCardActionDescriptor[] } {
  const openInBrowser = () => {
    useLayoutStore.getState().openBrowserTab({
      url: card.url,
      title: card.title,
    });
  };
  return {
    primaryAction: openInBrowser,
    items: [
      {
        id: "open-browser",
        label: t("markdown.openInBrowserPane"),
        iconKind: "globe",
        onSelect: openInBrowser,
      },
      {
        id: "open-system",
        label: t("markdown.openInSystemBrowser"),
        iconKind: "external",
        onSelect: () => {
          void openExternalUrl(card.url).catch(() => {
            appToast.error(t("errors.openExternalUrlFailed"));
          });
        },
      },
      {
        id: "copy-url",
        label: t("markdown.copyLink"),
        iconKind: "copy",
        separatorBefore: true,
        onSelect: () => {
          void writeClipboardText(card.url).then((ok) => {
            if (ok) appToast.info(t("markdown.copied"));
          });
        },
      },
    ],
  };
}

// Builds preview, source, external-editor, reveal, and copy actions for a workspace file card.
function buildWorkspaceFileCardActions(
  card: Extract<PreviewCardCandidate, { relativePath: string }>,
  ctx: MarkdownWorkspaceContextValue | null,
  t: TFunction,
  platform: HostPlatform,
): { primaryAction: () => void; items: PreviewCardActionDescriptor[] } {
  const target = toFileTarget(card.relativePath, card.title);
  const openHtml = () => {
    if (!ctx) return;
    openWorkspaceHtmlInBrowser({
      workspaceId: ctx.workspaceId,
      relativePath: card.relativePath,
      worktreePath: ctx.worktreePath,
      title: card.title,
    });
  };
  const openSource = () => {
    if (!ctx) return;
    void openWorkspaceLinkTarget(ctx, target, { preferSourcePreview: true });
  };
  const sharedTail: PreviewCardActionDescriptor[] = [
    {
      id: "open-external",
      label: t("markdown.openInExternalEditor"),
      iconKind: "external",
      separatorBefore: true,
      onSelect: () => {
        if (ctx) void openWorkspaceTargetExternal(ctx, target);
      },
    },
    {
      id: "reveal",
      label: t(resolveRevealInFileManagerKey(platform)),
      iconKind: "folder",
      onSelect: () => {
        if (ctx) void revealWorkspaceTargetInFileManager(ctx, target);
      },
    },
    {
      id: "copy-path",
      label: t("markdown.copyRelativePath"),
      iconKind: "copy",
      separatorBefore: true,
      onSelect: () => {
        void writeClipboardText(card.relativePath).then((ok) => {
          if (ok) appToast.info(t("markdown.copiedRelativePath"));
        });
      },
    },
  ];
  if (card.kind === "html") {
    return {
      primaryAction: openHtml,
      items: [
        {
          id: "preview-html",
          label: t("markdown.previewHtmlInBrowser"),
          iconKind: "globe",
          onSelect: openHtml,
        },
        {
          id: "view-source",
          label: t("markdown.viewSource"),
          iconKind: "code",
          onSelect: openSource,
        },
        ...sharedTail,
      ],
    };
  }
  return {
    primaryAction: openSource,
    items: [
      {
        id: "open-side-pane",
        label: t("markdown.openInSidePane"),
        iconKind: "panel",
        onSelect: openSource,
      },
      ...sharedTail,
    ],
  };
}

// Resolves the primary action and matching split-menu/context-menu items for a deliverable card.
export function buildPreviewCardActions(
  card: PreviewCardCandidate,
  ctx: MarkdownWorkspaceContextValue | null,
  t: TFunction,
  platform: HostPlatform,
): { primaryAction: () => void; items: PreviewCardActionDescriptor[] } {
  return card.kind === "localhost"
    ? buildLocalhostCardActions(card, t)
    : buildWorkspaceFileCardActions(card, ctx, t, platform);
}
