/**
 * Thin wrapper wiring the shared text-selection floating bar to rendered Markdown file previews.
 */
import type { RefObject } from "react";
import { useScopedSelectionActions } from "@/components/selection-bar";
import { HOME_COMPOSER_SCOPE, useNavigationStore } from "@/state";

// Enables Quote on rendered Markdown previews (targeting Home draft when no thread is active) and Side Chat when a thread is open.
export function usePreviewSelectionActions(
  rootRef: RefObject<HTMLElement | null>,
  relativePath: string,
) {
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const targetScopeId = activeThreadId ?? HOME_COMPOSER_SCOPE;
  const actions = useScopedSelectionActions({
    targetThreadId: targetScopeId,
    rootRef,
    enabled: true,
    allowSideChat: Boolean(activeThreadId),
    overrideSourceKind: "file",
    overridePath: relativePath,
  });
  return { activeThreadId, targetScopeId, ...actions };
}
