/**
 * Host-validated deliverable card hook backed by a bounded LRU cache and a single batched
 * `validateWorkspaceReferences` IPC call per turn candidate signature.
 */
import { LRUCache } from "lru-cache";
import { useEffect, useMemo, useState } from "react";
import { validateWorkspaceReferences } from "@/agent/workspaceClient";
import type { MarkdownWorkspaceContextValue } from "@/components/markdown";
import { extractPathBasename } from "@/lib/executionRoot";
import {
  buildPreviewCardSignature,
  extractPreviewCardCandidates,
  MAX_VISIBLE_PREVIEW_CARDS,
  type PreviewCardCandidate,
} from "./assistantPreviewCardModel";

export const MAX_PREVIEW_VALIDATION_CACHE = 128;
const PREVIEW_VALIDATION_TTL_MS = 30_000;

export interface PreviewValidationEntry {
  valid: boolean;
  kind: "file" | "directory" | null;
  relativePath: string;
}

// Creates a bounded TTL LRU cache storing validated preview-card results per turn signature.
export function createPreviewValidationCache(
  maxEntries = MAX_PREVIEW_VALIDATION_CACHE,
  ttlMs = PREVIEW_VALIDATION_TTL_MS,
) {
  return new LRUCache<string, readonly PreviewCardCandidate[]>({
    max: maxEntries,
    ttl: ttlMs,
  });
}

const validationCache = createPreviewValidationCache();

// Deduplicates validated file candidates by canonical path and caps visible cards at `MAX_VISIBLE_PREVIEW_CARDS`.
export function mergeValidatedPreviewCards(
  fileCandidates: readonly Extract<
    PreviewCardCandidate,
    { relativePath: string }
  >[],
  results: readonly (PreviewValidationEntry | undefined)[],
  localhostCandidates: readonly Extract<
    PreviewCardCandidate,
    { kind: "localhost" }
  >[],
): PreviewCardCandidate[] {
  const seenKeys = new Set<string>();
  const validatedFiles: PreviewCardCandidate[] = [];
  for (let idx = 0; idx < fileCandidates.length; idx += 1) {
    const candidate = fileCandidates[idx];
    const result = results[idx];
    if (!candidate || !result?.valid || result.kind !== "file") continue;
    const canonicalPath = result.relativePath;
    const key = `file:${canonicalPath.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    validatedFiles.push({
      ...candidate,
      key,
      relativePath: canonicalPath,
      title: extractPathBasename(canonicalPath),
    });
  }
  return [...validatedFiles, ...localhostCandidates].slice(
    0,
    MAX_VISIBLE_PREVIEW_CARDS,
  );
}

// Resolves host-validated deliverable preview cards for one settled assistant Markdown reply.
export function useAssistantPreviewCards(params: {
  ctx: MarkdownWorkspaceContextValue | null;
  markdown: string;
  changedPaths: readonly string[];
  enabled: boolean;
}): readonly PreviewCardCandidate[] {
  const { ctx, markdown, changedPaths, enabled } = params;
  const executionPath = ctx?.executionPath ?? null;
  const candidates = useMemo(
    () =>
      enabled
        ? extractPreviewCardCandidates(markdown, changedPaths, executionPath)
        : [],
    [changedPaths, enabled, executionPath, markdown],
  );
  const signature = useMemo(
    () => buildPreviewCardSignature(candidates),
    [candidates],
  );
  const fileCandidates = useMemo(
    () =>
      candidates.filter(
        (
          item,
        ): item is Extract<PreviewCardCandidate, { relativePath: string }> =>
          item.kind !== "localhost",
      ),
    [candidates],
  );
  const localhostCandidates = useMemo(
    () =>
      candidates.filter(
        (item): item is Extract<PreviewCardCandidate, { kind: "localhost" }> =>
          item.kind === "localhost",
      ),
    [candidates],
  );

  const cacheKey =
    ctx && fileCandidates.length > 0 ? `${ctx.rootKey}::${signature}` : null;
  const [resolvedCards, setResolvedCards] = useState<
    readonly PreviewCardCandidate[]
  >(() => {
    if (!enabled) return [];
    if (cacheKey) return validationCache.get(cacheKey) ?? localhostCandidates;
    return localhostCandidates.slice(0, MAX_VISIBLE_PREVIEW_CARDS);
  });

  useEffect(() => {
    if (!enabled || candidates.length === 0) {
      setResolvedCards([]);
      return;
    }
    if (!ctx || fileCandidates.length === 0 || !cacheKey) {
      setResolvedCards(localhostCandidates.slice(0, MAX_VISIBLE_PREVIEW_CARDS));
      return;
    }
    const cached = validationCache.get(cacheKey);
    if (cached) {
      setResolvedCards(cached);
      return;
    }

    let cancelled = false;
    void validateWorkspaceReferences({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      references: fileCandidates.map((item) => ({
        relativePath: item.relativePath,
        label: item.title,
        kind: "file" as const,
      })),
    })
      .then((results) => {
        if (cancelled) return;
        const merged = mergeValidatedPreviewCards(
          fileCandidates,
          results.map((item) => ({
            relativePath: item.relativePath,
            valid: item.valid,
            kind:
              item.kind === "file" || item.kind === "directory"
                ? item.kind
                : null,
          })),
          localhostCandidates,
        );
        validationCache.set(cacheKey, merged);
        setResolvedCards(merged);
      })
      .catch(() => {
        if (cancelled) return;
        setResolvedCards(
          localhostCandidates.slice(0, MAX_VISIBLE_PREVIEW_CARDS),
        );
      });

    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    candidates.length,
    ctx,
    enabled,
    fileCandidates,
    localhostCandidates,
  ]);

  return resolvedCards;
}
