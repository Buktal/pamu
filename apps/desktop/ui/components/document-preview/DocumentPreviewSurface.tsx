/**
 * Lazy-loaded read-only document preview router isolating PDF, DOCX, XLSX/XLS, and PPTX engines
 * behind a local React error boundary and Suspense fallback.
 */
import { AlertCircle, ExternalLink } from "lucide-react";
import { lazy, Suspense, useMemo } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import {
  buildDocumentPreviewResetKeys,
  type DocumentPreviewKind,
  decodeBase64ToBytes,
} from "./documentPreviewModel";

const PdfDocumentViewer = lazy(() => import("./PdfDocumentViewer"));
const DocxDocumentViewer = lazy(() => import("./DocxDocumentViewer"));
const XlsxDocumentViewer = lazy(() => import("./XlsxDocumentViewer"));
const PptxDocumentViewer = lazy(() => import("./PptxDocumentViewer"));

function DocumentPreviewFallback({
  description,
  onOpenExternal,
}: {
  description?: string;
  onOpenExternal?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      compact
      icon={
        <AlertCircle className="size-4 text-destructive-surface-foreground" />
      }
      title={t("documentPreview.loadErrorTitle")}
      description={description || t("documentPreview.loadErrorDescription")}
      action={
        onOpenExternal ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenExternal}
          >
            <ExternalLink />
            <span>{t("documentPreview.openExternal")}</span>
          </Button>
        ) : undefined
      }
      className="min-h-0 flex-1"
    />
  );
}

export interface DocumentPreviewSurfaceProps {
  documentKind: DocumentPreviewKind;
  fileName: string;
  relativePath?: string;
  dataBase64: string;
  targetScopeId?: string | null;
  onOpenExternal?: () => void;
}

// Decodes document bytes once and mounts the matching lazy read-only viewer behind an error boundary.
export function DocumentPreviewSurface({
  documentKind,
  fileName,
  relativePath,
  dataBase64,
  targetScopeId = null,
  onOpenExternal,
}: DocumentPreviewSurfaceProps) {
  const { t } = useTranslation();
  const decoded = useMemo(() => {
    try {
      return { bytes: decodeBase64ToBytes(dataBase64), error: null };
    } catch (err: unknown) {
      return {
        bytes: null,
        error:
          err instanceof Error
            ? err.message
            : t("documentPreview.loadErrorDescription"),
      };
    }
  }, [dataBase64, t]);

  if (decoded.error || !decoded.bytes) {
    return (
      <DocumentPreviewFallback
        description={decoded.error ?? undefined}
        onOpenExternal={onOpenExternal}
      />
    );
  }

  const documentKey = relativePath ?? fileName;
  const resetKeys = buildDocumentPreviewResetKeys(
    documentKind,
    documentKey,
    decoded.bytes,
  );

  return (
    <ErrorBoundary
      resetKeys={[...resetKeys]}
      fallbackRender={({ error }) => (
        <DocumentPreviewFallback
          description={error instanceof Error ? error.message : String(error)}
          onOpenExternal={onOpenExternal}
        />
      )}
    >
      <Suspense
        fallback={
          <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loading")}</span>
          </div>
        }
      >
        {documentKind === "pdf" ? (
          <PdfDocumentViewer
            key={documentKey}
            bytes={decoded.bytes}
            fileName={fileName}
          />
        ) : documentKind === "docx" ? (
          <DocxDocumentViewer
            key={documentKey}
            bytes={decoded.bytes}
            fileName={fileName}
          />
        ) : documentKind === "xlsx" ? (
          <XlsxDocumentViewer
            key={documentKey}
            bytes={decoded.bytes}
            fileName={fileName}
          />
        ) : (
          <PptxDocumentViewer
            key={documentKey}
            bytes={decoded.bytes}
            fileName={fileName}
            relativePath={relativePath}
            targetScopeId={targetScopeId}
          />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
