/** Git URL clone tab with remote URL input, destination directory picker, and folder name field. */
import { FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Input } from "@/components/ui/input";

interface CloneUrlTabProps {
  cloneUrl: string;
  onCloneUrlChange: (value: string) => void;
  urlError: boolean;
  parentDirectory: string;
  onParentDirectoryChange: (value: string) => void;
  onBrowseParentDirectory: () => void;
  folderName: string;
  onFolderNameChange: (value: string) => void;
  folderNameError: boolean;
  targetPathPreview: string;
  disabled: boolean;
}

/** Renders the Clone URL form for HTTPS, SSH, or Git repository URLs. */
export function CloneUrlTab({
  cloneUrl,
  onCloneUrlChange,
  urlError,
  parentDirectory,
  onParentDirectoryChange,
  onBrowseParentDirectory,
  folderName,
  onFolderNameChange,
  folderNameError,
  targetPathPreview,
  disabled,
}: CloneUrlTabProps) {
  const { t } = useTranslation();

  return (
    <div className="space-y-3.5" data-testid="add-repo-url-panel">
      <div className="space-y-1.5">
        <label
          htmlFor="add-repo-url-input"
          className="text-xs font-medium text-foreground"
        >
          {t("addRepository.urlLabel")}
        </label>
        <Input
          id="add-repo-url-input"
          value={cloneUrl}
          onChange={(event) => onCloneUrlChange(event.target.value)}
          placeholder={t("addRepository.urlPlaceholder")}
          disabled={disabled}
          aria-invalid={urlError}
          data-testid="add-repo-url-input"
          className="h-8 font-mono text-xs"
        />
        {urlError && (
          <p className="text-[11px] text-destructive">
            {t("addRepository.urlInvalid")}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="add-repo-url-dest"
          className="text-xs font-medium text-foreground"
        >
          {t("addRepository.destinationLabel")}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="add-repo-url-dest"
            value={parentDirectory}
            onChange={(event) => onParentDirectoryChange(event.target.value)}
            placeholder={t("addRepository.destinationPlaceholder")}
            disabled={disabled}
            data-testid="add-repo-url-destination"
            className="h-8 min-w-0 flex-1 font-mono text-xs"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onBrowseParentDirectory}
            disabled={disabled}
            data-testid="add-repo-url-browse"
          >
            <FolderOpen className="size-3.5" />
            {t("addRepository.browseFolder")}
          </Button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="add-repo-folder-name"
          className="text-xs font-medium text-foreground"
        >
          {t("addRepository.folderNameLabel")}
        </label>
        <Input
          id="add-repo-folder-name"
          value={folderName}
          onChange={(event) => onFolderNameChange(event.target.value)}
          placeholder={t("addRepository.folderNamePlaceholder")}
          disabled={disabled}
          aria-invalid={folderNameError}
          data-testid="add-repo-folder-name"
          className="h-8 font-mono text-xs"
        />
        {folderNameError ? (
          <p className="text-[11px] text-destructive">
            {t("addRepository.folderNameInvalid")}
          </p>
        ) : (
          targetPathPreview && (
            <p
              data-testid="add-repo-target-preview"
              className="truncate font-mono text-[11px] text-muted-foreground"
            >
              {t("addRepository.targetPathPreview", {
                path: targetPathPreview,
              })}
            </p>
          )
        )}
      </div>
    </div>
  );
}
