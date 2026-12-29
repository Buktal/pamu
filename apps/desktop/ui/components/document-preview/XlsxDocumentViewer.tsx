/**
 * Read-only XLSX/XLS workbook viewer backed by `@extend-ai/react-xlsx` with bundled WASM,
 * dark/light theme synchronization, accessible multi-sheet tabs, and guarded external links.
 */
import {
  setWasmSource,
  XlsxViewer,
  type XlsxViewerController,
  type XlsxWorkbookTab,
} from "@extend-ai/react-xlsx";
import xlsxWasmUrl from "@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url";
import { cn } from "cn";
import { AlertCircle } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { useResolvedThemeMode } from "@/lib/theme";
import {
  cloneBytesToArrayBuffer,
  installDocumentLinkGuard,
} from "./documentPreviewModel";

setWasmSource(xlsxWasmUrl);

export interface XlsxDocumentViewerProps {
  bytes: Uint8Array;
  fileName: string;
}

// Resolves the target visible tab entry and position for roving Arrow/Home/End keyboard navigation.
export function resolveNextVisibleSheetTab(
  key: string,
  visibleIndex: number,
  visibleTabs: readonly Pick<XlsxWorkbookTab, "index">[],
): { position: number; tabIndex: number } | null {
  const count = visibleTabs.length;
  if (count === 0) return null;
  let position = -1;
  if (key === "ArrowRight") position = (visibleIndex + 1) % count;
  else if (key === "ArrowLeft") position = (visibleIndex - 1 + count) % count;
  else if (key === "Home") position = 0;
  else if (key === "End") position = count - 1;
  if (position < 0) return null;
  const target = visibleTabs[position];
  return target ? { position, tabIndex: target.index } : null;
}

// Moves focus and active worksheet index across visible tabs while skipping hidden sheets.
function handleSheetTabKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  visibleIndex: number,
  visibleTabs: readonly XlsxWorkbookTab[],
  controller: XlsxViewerController,
  tabRefs: React.RefObject<(HTMLButtonElement | null)[]>,
) {
  const next = resolveNextVisibleSheetTab(event.key, visibleIndex, visibleTabs);
  if (!next) return;
  event.preventDefault();
  controller.setActiveTabIndex(next.tabIndex);
  tabRefs.current[next.position]?.focus();
}

// Renders an accessible multi-sheet tab bar above the read-only workbook canvas.
function WorkbookSheetTabs({
  controller,
}: {
  controller: XlsxViewerController;
}) {
  const { t } = useTranslation();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  const visibleTabs = controller.tabs.filter(
    (tab) => tab.visibility !== "hidden" && tab.visibility !== "veryHidden",
  );
  useEffect(() => {
    void visibleTabs.length;
    const el = listRef.current;
    if (!el) return;
    const update = () => {
      setFadeLeft(el.scrollLeft > 2);
      setFadeRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 2);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [visibleTabs.length]);
  if (visibleTabs.length === 0) return null;

  return (
    <div
      ref={listRef}
      role="tablist"
      data-fade-left={String(fadeLeft)}
      data-fade-right={String(fadeRight)}
      aria-label={t("documentPreview.sheetsLabel")}
      className="pamu-scrollbar-hidden pamu-scroll-fade-x flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-card px-2.5"
    >
      {visibleTabs.map((tab, visibleIndex) => {
        const selected = tab.index === controller.activeTabIndex;
        return (
          <Pressable
            key={tab.id}
            ref={(el) => {
              tabRefs.current[visibleIndex] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => controller.setActiveTabIndex(tab.index)}
            onKeyDown={(event) =>
              handleSheetTabKeyDown(
                event,
                visibleIndex,
                visibleTabs,
                controller,
                tabRefs,
              )
            }
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "bg-selected font-medium text-foreground"
                : "text-muted-foreground hover:bg-hover hover:text-foreground",
            )}
          >
            {tab.name}
          </Pressable>
        );
      })}
    </div>
  );
}

// Renders a read-only XLSX/XLS workbook synced to the active desktop color theme.
export default function XlsxDocumentViewer({
  bytes,
  fileName,
}: XlsxDocumentViewerProps) {
  const { t } = useTranslation();
  const themeMode = useResolvedThemeMode();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileBuffer = useMemo(() => cloneBytesToArrayBuffer(bytes), [bytes]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return installDocumentLinkGuard(root);
  }, []);

  return (
    <div
      ref={rootRef}
      data-testid="xlsx-document-viewer"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <XlsxViewer
        file={fileBuffer}
        fileName={fileName}
        readOnly
        isDark={themeMode === "dark"}
        rounded={false}
        showDefaultToolbar={false}
        className="min-h-0 flex-1"
        toolbar={(controller) => <WorkbookSheetTabs controller={controller} />}
        loadingState={
          <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loading")}</span>
          </div>
        }
        emptyState={
          <EmptyState
            compact
            title={t("documentPreview.emptyWorkbook")}
            className="h-full"
          />
        }
        errorState={(err) => (
          <EmptyState
            compact
            icon={
              <AlertCircle className="size-4 text-destructive-surface-foreground" />
            }
            title={t("documentPreview.loadErrorTitle")}
            description={
              err.message || t("documentPreview.loadErrorDescription")
            }
            className="h-full"
          />
        )}
      />
    </div>
  );
}
