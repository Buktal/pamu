/**
 * Compact import dropdown trigger for Settings -> Skills supporting local folder and `.zip`
 * archive selection while keeping at most one filled primary (`default`) CTA per screen.
 */
import {
  ChevronDown,
  FileArchive,
  FolderOpen,
  GitBranch,
  Globe,
  Plus,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { RemoteSkillInstallMode } from "./useRemoteSkillInstall";

export interface SkillImportMenuProps {
  variant: "outline" | "default";
  testId: string;
  disabled?: boolean;
  onImportFolder: () => void;
  onImportArchive: () => void;
  onOpenRemoteInstall?: (mode: RemoteSkillInstallMode) => void;
}

// Renders the skill import menu button for either group headers (`outline`) or empty states (`default`).
export function SkillImportMenu({
  variant,
  testId,
  disabled = false,
  onImportFolder,
  onImportArchive,
  onOpenRemoteInstall,
}: SkillImportMenuProps) {
  const { t } = useTranslation();
  const label =
    variant === "default"
      ? t("extensions.skills.importSkill")
      : t("extensions.skills.importAction");

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={variant}
            size="lg"
            disabled={disabled}
            data-testid={testId}
          />
        }
      >
        <Plus data-icon="inline-start" />
        <span>{label}</span>
        <ChevronDown data-icon="inline-end" className="size-3.5 opacity-80" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align="end" side="bottom" sideOffset={6}>
        {onOpenRemoteInstall && (
          <>
            <DropdownMenuGroup>
              <AppDropdownMenuItem
                data-testid="skills-import-remote-directory-item"
                onClick={() => onOpenRemoteInstall("directory")}
                className="gap-2"
              >
                <Globe className="size-3.5 text-muted-foreground" />
                <span>{t("remoteSkills.importRemoteDirectory")}</span>
              </AppDropdownMenuItem>
              <AppDropdownMenuItem
                data-testid="skills-import-remote-repo-item"
                onClick={() => onOpenRemoteInstall("repository")}
                className="gap-2"
              >
                <GitBranch className="size-3.5 text-muted-foreground" />
                <span>{t("remoteSkills.importRemoteRepo")}</span>
              </AppDropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            data-testid="skills-import-folder-item"
            onClick={onImportFolder}
            className="gap-2"
          >
            <FolderOpen className="size-3.5 text-muted-foreground" />
            <span>{t("extensions.skills.importFolder")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            data-testid="skills-import-archive-item"
            onClick={onImportArchive}
            className="gap-2"
          >
            <FileArchive className="size-3.5 text-muted-foreground" />
            <span>{t("extensions.skills.importArchive")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
