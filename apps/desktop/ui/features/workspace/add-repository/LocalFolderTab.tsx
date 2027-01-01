/** Local folder tab launching the native directory picker and workspace trust flow. */
import { FolderOpen, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";

interface LocalFolderTabProps {
  opening: boolean;
  onOpenLocalFolder: () => void;
}

/** Renders the Local Folder tab for opening an existing repository directory on disk. */
export function LocalFolderTab({
  opening,
  onOpenLocalFolder,
}: LocalFolderTabProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="add-repo-local-panel"
      className="flex min-h-[210px] flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-surface/40 px-6 py-8 text-center"
    >
      <div className="flex size-11 items-center justify-center rounded-full border border-border bg-card text-foreground">
        <FolderOpen className="size-5" />
      </div>
      <div className="max-w-xs space-y-1">
        <p className="text-sm font-medium text-foreground">
          {t("addRepository.localFolderTitle")}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("addRepository.localFolderBody")}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        onClick={onOpenLocalFolder}
        disabled={opening}
        data-testid="add-repo-local-choose"
      >
        {opening ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <FolderOpen className="size-3.5" />
        )}
        {opening
          ? t("addRepository.openingLocalFolder")
          : t("addRepository.chooseLocalFolder")}
      </Button>
    </div>
  );
}
