/**
 * Focused helper utilities and thin platform adapters supporting `useComposerAttachments`:
 * React Query provider capabilities lookup, FileReader base64 encoding, clipboard extraction,
 * and Tauri native + HTML5 drop-zone adapters feeding the single `composerDropRouter`.
 */

import type { ProviderCapabilities } from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef } from "react";
import { listProviders } from "@/agent/client";
import { subscribeDragDrop } from "@/agent/shell";
import {
  type ComposerDropPayload,
  extractDroppedPathsFromTransfer,
  shouldInterceptHtmlDrop,
} from "@/features/threads/composer/composerDropRouter";
import { useSafeQueryClient } from "@/lib/queryClient";

/** Shared React Query cache key for runtime-declared provider attachment capabilities. */
export const PROVIDER_CAPABILITIES_QUERY_KEY = [
  "agent-provider-capabilities",
] as const;

const EMPTY_CAPABILITIES_MAP: Record<string, ProviderCapabilities> = {};

// Queries authoritative `ProviderCapabilities` from Rust `agent_providers` via React Query.
export function useProviderCapabilitiesMap(): Record<
  string,
  ProviderCapabilities
> {
  const queryClient = useSafeQueryClient();
  const query = useQuery<Record<string, ProviderCapabilities>>(
    {
      queryKey: PROVIDER_CAPABILITIES_QUERY_KEY,
      queryFn: async () => {
        const providers = await listProviders();
        const map: Record<string, ProviderCapabilities> = {};
        for (const provider of providers) {
          map[provider.id] = provider.capabilities;
        }
        return map;
      },
      staleTime: Number.POSITIVE_INFINITY,
      gcTime: 30 * 60 * 1000,
      retry: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );
  return query.data ?? EMPTY_CAPABILITIES_MAP;
}

// Encodes a browser File/Blob to base64 without the `data:...;base64,` prefix.
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取剪贴板文件"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIndex = result.indexOf(",");
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

// Checks whether a Tauri physical/logical drop point lies inside a composer DOM container.
export function isPointInsideElement(
  element: HTMLElement | null,
  position: { x: number; y: number },
): boolean {
  if (!element) return true;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const fitsLogical =
    position.x >= rect.left &&
    position.x <= rect.right &&
    position.y >= rect.top &&
    position.y <= rect.bottom;
  if (fitsLogical) return true;
  const scaledX = position.x / dpr;
  const scaledY = position.y / dpr;
  return (
    scaledX >= rect.left &&
    scaledX <= rect.right &&
    scaledY >= rect.top &&
    scaledY <= rect.bottom
  );
}

// Extracts File instances from a clipboard DataTransfer object across browser/WebView variants.
export function extractClipboardFiles(clipboard: DataTransfer): File[] {
  const files: File[] = [];
  if (clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      files.push(file);
    }
    return files;
  }
  if (clipboard.items) {
    for (const item of Array.from(clipboard.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

// Checks whether a DOM drag event carries droppable file or URI payloads.
function hasDroppableFilePayload(dataTransfer: DataTransfer | null): boolean {
  const types = dataTransfer?.types;
  if (!types) return false;
  return types.includes("Files") || types.includes("text/uri-list");
}

// Thin Tauri OS drag-drop adapter delegating drop payloads to the unified composer drop router.
export function useNativeComposerDragDrop(params: {
  disabled: boolean;
  dropZoneRef: RefObject<HTMLDivElement | null>;
  onDragOverChange: (dragOver: boolean) => void;
  onDropPayload: (payload: ComposerDropPayload) => void;
}): void {
  const { disabled, dropZoneRef, onDragOverChange, onDropPayload } = params;
  const onDropRef = useRef(onDropPayload);
  onDropRef.current = onDropPayload;

  useEffect(() => {
    if (disabled) {
      onDragOverChange(false);
      return;
    }
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeDragDrop((event) => {
      if (!active) return;
      if (event.type === "leave") {
        onDragOverChange(false);
        return;
      }
      if (event.type === "enter" || event.type === "over") {
        onDragOverChange(
          isPointInsideElement(dropZoneRef.current, event.position),
        );
        return;
      }
      if (event.type === "drop") {
        const inside = isPointInsideElement(
          dropZoneRef.current,
          event.position,
        );
        onDragOverChange(false);
        if (!inside || event.paths.length === 0) return;
        onDropRef.current({ kind: "paths", paths: event.paths });
      }
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [disabled, dropZoneRef, onDragOverChange]);
}

// Thin HTML5 drag-and-drop adapter delegating transfer payloads to the unified composer drop router.
export function useHtmlComposerDropZone(params: {
  disabled: boolean;
  workspacePath: string | null;
  dropZoneRef: RefObject<HTMLDivElement | null>;
  onDragOverChange: (dragOver: boolean) => void;
  onDropPayload: (payload: ComposerDropPayload) => void;
}): void {
  const {
    disabled,
    workspacePath,
    dropZoneRef,
    onDragOverChange,
    onDropPayload,
  } = params;
  const htmlDragDepthRef = useRef(0);
  const onDropRef = useRef(onDropPayload);
  onDropRef.current = onDropPayload;

  useEffect(() => {
    const node = dropZoneRef.current;
    if (!node || disabled) {
      htmlDragDepthRef.current = 0;
      onDragOverChange(false);
      return;
    }

    const onDragEnter = (event: DragEvent) => {
      if (!hasDroppableFilePayload(event.dataTransfer)) return;
      event.preventDefault();
      htmlDragDepthRef.current += 1;
      onDragOverChange(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!hasDroppableFilePayload(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasDroppableFilePayload(event.dataTransfer)) return;
      htmlDragDepthRef.current = Math.max(0, htmlDragDepthRef.current - 1);
      if (htmlDragDepthRef.current === 0) {
        onDragOverChange(false);
      }
    };
    const onDrop = (event: DragEvent) => {
      htmlDragDepthRef.current = 0;
      onDragOverChange(false);
      if (event.defaultPrevented || !event.dataTransfer) return;
      // Leave ordinary plain-text drags untouched so Lexical native text drop keeps working.
      if (
        !shouldInterceptHtmlDrop({
          dataTransfer: event.dataTransfer,
          workspacePath,
        })
      ) {
        return;
      }
      const paths = extractDroppedPathsFromTransfer(event.dataTransfer);
      const files = Array.from(event.dataTransfer.files ?? []);
      event.preventDefault();
      onDropRef.current({ kind: "transfer", paths, files });
    };

    node.addEventListener("dragenter", onDragEnter);
    node.addEventListener("dragover", onDragOver);
    node.addEventListener("dragleave", onDragLeave);
    node.addEventListener("drop", onDrop);
    return () => {
      htmlDragDepthRef.current = 0;
      onDragOverChange(false);
      node.removeEventListener("dragenter", onDragEnter);
      node.removeEventListener("dragover", onDragOver);
      node.removeEventListener("dragleave", onDragLeave);
      node.removeEventListener("drop", onDrop);
    };
  }, [disabled, dropZoneRef, onDragOverChange, workspacePath]);
}
