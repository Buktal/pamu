/**
 * Shared scope dropdown for Settings -> Extensions views (MCP servers, Skills, and Rules):
 * switches between the global scope and one registered workspace using `AppSelect`.
 */
import type { Workspace } from "@pamu/contracts";
import { Folder, Globe } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect, type AppSelectOption } from "@/components/FormField";

const GLOBAL_SCOPE_VALUE = "global";
const WORKSPACE_SCOPE_PREFIX = "ws:";

export interface ExtensionsScopeSelectorProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  testId: string;
}

// Renders the global/workspace scope dropdown built on Pamu's shared AppSelect primitive.
export function ExtensionsScopeSelector({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  testId,
}: ExtensionsScopeSelectorProps) {
  const { t } = useTranslation();
  const options = useMemo<AppSelectOption<string>[]>(
    () => [
      {
        value: GLOBAL_SCOPE_VALUE,
        label: t("extensions.scopeUserGlobal"),
        icon: <Globe className="size-3.5" />,
        testId: `${testId}-option-global`,
      },
      ...workspaces.map((ws) => ({
        value: `${WORKSPACE_SCOPE_PREFIX}${ws.id}`,
        label: ws.name,
        icon: <Folder className="size-3.5" />,
        testId: `${testId}-option-${ws.id}`,
      })),
    ],
    [t, testId, workspaces],
  );

  const selectedValue = selectedWorkspaceId
    ? `${WORKSPACE_SCOPE_PREFIX}${selectedWorkspaceId}`
    : GLOBAL_SCOPE_VALUE;

  return (
    <AppSelect
      value={selectedValue}
      onValueChange={(next) => {
        if (next === GLOBAL_SCOPE_VALUE) {
          onSelectWorkspace(null);
        } else if (next.startsWith(WORKSPACE_SCOPE_PREFIX)) {
          onSelectWorkspace(next.slice(WORKSPACE_SCOPE_PREFIX.length));
        }
      }}
      options={options}
      ariaLabel={t("extensions.scopeSelectorLabel")}
      align="start"
      testId={testId}
      triggerClassName="w-44"
      popupClassName="min-w-48"
    />
  );
}
