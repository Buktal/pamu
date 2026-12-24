/**
 * Shared scope dropdown for Settings -> Extensions pages: switches between the global scope
 * and one registered workspace.
 */
import type { Workspace } from "@pamu/contracts";
import { Check, ChevronDown, Folder, Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface ExtensionsScopeSelectorProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  testId: string;
}

// Renders the global/workspace scope dropdown with a check on the active scope.
export function ExtensionsScopeSelector({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  testId,
}: ExtensionsScopeSelectorProps) {
  const { t } = useTranslation();
  const activeWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="lg"
            aria-label={t("extensions.scopeSelectorLabel")}
            data-testid={testId}
            className="gap-2 font-normal"
          />
        }
      >
        {activeWorkspace ? (
          <Folder className="size-3.5 text-muted-foreground" />
        ) : (
          <Globe className="size-3.5 text-muted-foreground" />
        )}
        <span className="max-w-44 truncate">
          {activeWorkspace
            ? activeWorkspace.name
            : t("extensions.scopeUserGlobal")}
        </span>
        <ChevronDown className="size-3.5 text-subtle-foreground" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-56 rounded-lg p-1.5"
      >
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            onClick={() => onSelectWorkspace(null)}
            className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
          >
            <span className="inline-flex items-center gap-2">
              <Globe className="size-3.5 text-muted-foreground" />
              <span>{t("extensions.scopeUserGlobal")}</span>
            </span>
            {selectedWorkspaceId === null && (
              <Check className="size-3.5 shrink-0 text-foreground" />
            )}
          </AppDropdownMenuItem>
          {workspaces.map((ws) => (
            <AppDropdownMenuItem
              key={ws.id}
              onClick={() => onSelectWorkspace(ws.id)}
              className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{ws.name}</span>
              </span>
              {selectedWorkspaceId === ws.id && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </AppDropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
