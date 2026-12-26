/**
 * Shared toolbar for Settings -> Extensions views (MCP servers, Skills, Project rules).
 * Aligns scope selector, provider selector, and search input with CJK IME-safe Escape clearing.
 */
import type { ProviderInstanceConfig, Workspace } from "@pamu/contracts";
import { Search, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { handleImeSafeSearchEscape } from "@/lib/ime";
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
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel: string;
}

// Renders the shared scope/agent/search toolbar across Extensions settings pages.
export function ExtensionsToolbar({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  scopeTestId,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId = null,
  onSelectProviderInstance,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder,
  searchAriaLabel,
}: ExtensionsToolbarProps) {
  const { t } = useTranslation();
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Clears the search text on non-composing unmodified Escape without closing Settings.
  const handleSearchKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    handleImeSafeSearchEscape(event, searchQuery, () =>
      onSearchQueryChange(""),
    );
  };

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
      </div>

      <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
        <AppInputGroup className="h-8 w-full rounded-lg border-input-border bg-input hover:border-input-border-hover sm:w-64">
          <InputGroupAddon align="inline-start">
            <Search className="size-4 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={searchInputRef}
            type="text"
            role="searchbox"
            spellCheck={false}
            autoComplete="off"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
          />
          {searchQuery.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("extensions.clearSearch")}
                onClick={() => {
                  onSearchQueryChange("");
                  searchInputRef.current?.focus();
                }}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>
    </div>
  );
}
