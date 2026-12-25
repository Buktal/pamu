/**
 * Shared toolbar for Settings -> Extensions views (Rules & Skills, MCP servers).
 * Aligns scope selector, provider selector, optional flat filter control, search input, and refresh.
 */
import type { ProviderInstanceConfig, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import { RefreshCw, Search, X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { ExtensionsProviderSelector } from "./ExtensionsProviderSelector";
import { ExtensionsScopeSelector } from "./ExtensionsScopeSelector";

export interface ExtensionsToolbarProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  scopeTestId: string;
  providerInstances?: readonly ProviderInstanceConfig[];
  selectedProviderInstanceId?: string;
  defaultProviderInstanceId?: string | null;
  onSelectProviderInstance?: (instanceId: string) => void;
  filterSlot?: ReactNode;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel: string;
  isFetching: boolean;
  onRefresh: () => void;
  refreshTestId?: string;
}

// Renders the shared scope/agent/filter/search/refresh toolbar across Extensions settings pages.
export function ExtensionsToolbar({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  scopeTestId,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId = null,
  onSelectProviderInstance,
  filterSlot,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder,
  searchAriaLabel,
  isFetching,
  onRefresh,
  refreshTestId,
}: ExtensionsToolbarProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ExtensionsScopeSelector
          workspaces={workspaces}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelectWorkspace={onSelectWorkspace}
          testId={scopeTestId}
        />

        <ExtensionsProviderSelector
          instances={providerInstances}
          selectedInstanceId={selectedProviderInstanceId}
          defaultInstanceId={defaultProviderInstanceId}
          onSelectInstance={onSelectProviderInstance}
        />

        {filterSlot}
      </div>

      <div className="flex items-center gap-2">
        <AppInputGroup className="h-8 w-64 rounded-lg border-input-border bg-input">
          <InputGroupAddon align="inline-start">
            <Search className="size-4 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
          />
          {searchQuery.trim().length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("extensions.clearSearch")}
                onClick={() => onSearchQueryChange("")}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>

        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={isFetching}
          data-testid={refreshTestId}
          onClick={onRefresh}
          className="gap-1.5"
        >
          <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} />
          <span>{t("extensions.refresh")}</span>
        </Button>
      </div>
    </div>
  );
}
