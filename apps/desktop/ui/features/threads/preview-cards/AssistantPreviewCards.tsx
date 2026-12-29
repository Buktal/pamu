/**
 * Flat host-validated deliverable preview cards rendered above `TurnCheckpointCard`.
 * Pairs a full-card transparent trigger with a connected `OpenSplitButton` (`Open ⌄`)
 * and matching right-click context menu for HTML, localhost, document, and media outputs.
 */

import {
  Code2,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  PanelRightOpen,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  type MarkdownWorkspaceContextValue,
  useMarkdownWorkspaceContext,
} from "@/components/markdown";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import {
  OpenSplitButton,
  type OpenSplitButtonMenuItem,
} from "@/components/open-split-button";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useSettingsStore } from "@/state";
import type { PreviewCardCandidate } from "./assistantPreviewCardModel";
import {
  buildPreviewCardActions,
  type PreviewCardActionIconKind,
} from "./previewCardActions";
import { useAssistantPreviewCards } from "./useAssistantPreviewCards";

export interface AssistantPreviewCardsProps {
  markdown: string;
  changedPaths?: readonly string[];
  enabled?: boolean;
}

const SUBTITLE_KEY_MAP = {
  html: "previewCards.kindHtml",
  localhost: "previewCards.kindLocalhost",
  pdf: "previewCards.kindPdf",
  docx: "previewCards.kindDocx",
  xlsx: "previewCards.kindXlsx",
  pptx: "previewCards.kindPptx",
  markdown: "previewCards.kindMarkdown",
  video: "previewCards.kindVideo",
  audio: "previewCards.kindAudio",
} as const;

// Maps action descriptor icon kinds to shared Lucide icons for card menus.
function renderActionIcon(iconKind: PreviewCardActionIconKind): ReactNode {
  switch (iconKind) {
    case "globe":
      return <Globe />;
    case "code":
      return <Code2 />;
    case "panel":
      return <PanelRightOpen />;
    case "external":
      return <ExternalLink />;
    case "folder":
      return <FolderOpen />;
    case "copy":
      return <Copy />;
  }
}

// Renders one flat deliverable preview card with full-card trigger, split button, and context menu.
function AssistantPreviewCardRow({
  card,
  ctx,
}: {
  card: PreviewCardCandidate;
  ctx: MarkdownWorkspaceContextValue | null;
}) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const { primaryAction, items: rawItems } = buildPreviewCardActions(
    card,
    ctx,
    t,
    platform,
  );
  const items: OpenSplitButtonMenuItem[] = rawItems.map((item) => ({
    id: item.id,
    label: item.label,
    icon: renderActionIcon(item.iconKind),
    separatorBefore: item.separatorBefore,
    onSelect: item.onSelect,
  }));
  const subtitle = t(SUBTITLE_KEY_MAP[card.kind]);
  const tooltipTitle = card.kind === "localhost" ? card.url : card.relativePath;

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            data-testid={`assistant-preview-card-${card.kind}`}
            title={tooltipTitle}
            className="relative flex min-h-14 items-center gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-2.5 transition-colors hover:bg-surface-hover"
          />
        }
      >
        <Pressable
          type="button"
          aria-label={`${card.title} — ${subtitle}`}
          data-testid="assistant-preview-card-trigger"
          onClick={primaryAction}
          className="absolute inset-0 rounded-xl focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
        <span className="pointer-events-none relative z-10 flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface text-muted-foreground">
          {card.kind === "localhost" || card.kind === "html" ? (
            <Globe className="size-4" />
          ) : (
            <WorkspaceFileIcon
              name={card.title}
              kind="file"
              className="size-4"
            />
          )}
        </span>
        <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-base font-medium text-foreground">
            {card.title}
          </span>
          <span className="truncate text-sm text-subtle-foreground">
            {subtitle}
          </span>
        </div>
        <OpenSplitButton
          label={t("previewCards.openAction")}
          items={items}
          primaryAction={primaryAction}
          size="sm"
          stopPropagation
          menuTriggerAriaLabel={t("previewCards.moreOpenOptions")}
          testId="assistant-preview-card-open"
          className="relative z-10"
        />
      </ContextMenuTrigger>
      <AppContextMenuContent>
        {items.map((item) => (
          <Fragment key={item.id}>
            {item.separatorBefore && <ContextMenuSeparator />}
            <AppContextMenuItem
              disabled={item.disabled}
              onClick={item.onSelect}
            >
              {item.icon}
              <span>{item.label}</span>
            </AppContextMenuItem>
          </Fragment>
        ))}
      </AppContextMenuContent>
    </ContextMenu>
  );
}

// Renders host-validated deliverable preview cards below settled assistant text and above checkpoints.
export function AssistantPreviewCards({
  markdown,
  changedPaths = [],
  enabled = true,
}: AssistantPreviewCardsProps) {
  const ctx = useMarkdownWorkspaceContext();
  const cards = useAssistantPreviewCards({
    ctx,
    markdown,
    changedPaths,
    enabled,
  });

  if (cards.length === 0) return null;

  return (
    <div data-testid="assistant-preview-cards" className="flex flex-col gap-2">
      {cards.map((card) => (
        <AssistantPreviewCardRow key={card.key} card={card} ctx={ctx} />
      ))}
    </div>
  );
}
