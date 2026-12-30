/**
 * Settings -> Permissions page: flat per-workspace command allow and deny rule manager.
 * Rules are keyed by canonical repository root (shared across Git worktrees) and take effect immediately.
 */

import {
  type CommandRuleEffect,
  MAX_COMMAND_RULE_PATTERN_CHARS,
} from "@pamu/contracts";
import { Plus, Search, ShieldCheck, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { SettingsCard, SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { isImeComposing } from "@/lib/shortcuts";
import { useSettingsStore, useWorkspacesQuery } from "@/state";
import { PermissionRuleRow } from "./PermissionRuleRow";
import {
  buildWorkspaceRuleScopes,
  type CommandRuleEffectFilter,
  filterWorkspaceCommandRules,
  validateCommandRulePattern,
} from "./permissionRulesModel";

// Renders the Permissions settings section for managing per-workspace command allow/deny rules.
export function PermissionsSettingsSection() {
  const { t } = useTranslation();
  const { workspaces } = useWorkspacesQuery();
  const rulesByWorkspace = useSettingsStore(
    (state) => state.settings.workspaceCommandRules,
  );
  const upsertRule = useSettingsStore(
    (state) => state.upsertWorkspaceCommandRule,
  );
  const deleteRule = useSettingsStore(
    (state) => state.deleteWorkspaceCommandRule,
  );

  const scopes = useMemo(
    () => buildWorkspaceRuleScopes(rulesByWorkspace, workspaces),
    [rulesByWorkspace, workspaces],
  );

  const [selectedAddScope, setSelectedAddScope] = useState<string>("");
  const [addEffect, setAddEffect] = useState<CommandRuleEffect>("allow");
  const [addPattern, setAddPattern] = useState("");
  const [filterScope, setFilterScope] = useState<string>("all");
  const [filterEffect, setFilterEffect] =
    useState<CommandRuleEffectFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const effectiveAddScope = selectedAddScope || scopes[0]?.key || "";

  const filteredEntries = useMemo(
    () =>
      filterWorkspaceCommandRules(rulesByWorkspace, workspaces, {
        scopeKey: filterScope,
        effect: filterEffect,
        query: searchQuery,
      }),
    [rulesByWorkspace, workspaces, filterScope, filterEffect, searchQuery],
  );

  const handleAddRule = async () => {
    if (!effectiveAddScope) {
      setFormError(t("settings.permissions.error.noWorkspace"));
      return;
    }
    const validationError = validateCommandRulePattern(addPattern);
    if (validationError) {
      setFormError(
        t(`settings.permissions.error.${validationError}`, {
          max: MAX_COMMAND_RULE_PATTERN_CHARS,
        }),
      );
      return;
    }
    setFormError(null);
    setBusy(true);
    try {
      await upsertRule(effectiveAddScope, {
        id: crypto.randomUUID(),
        effect: addEffect,
        pattern: addPattern.trim(),
        createdAt: Date.now(),
      });
      setAddPattern("");
    } catch {
      setFormError(t("settings.permissions.error.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateRule = async (
    scopeKey: string,
    ruleId: string,
    createdAt: number,
    nextEffect: CommandRuleEffect,
    nextPattern: string,
  ) => {
    setFormError(null);
    setBusy(true);
    try {
      await upsertRule(scopeKey, {
        id: ruleId,
        effect: nextEffect,
        pattern: nextPattern,
        createdAt,
      });
    } catch {
      setFormError(t("settings.permissions.error.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRule = async (scopeKey: string, ruleId: string) => {
    setFormError(null);
    setBusy(true);
    try {
      await deleteRule(scopeKey, ruleId);
    } catch {
      setFormError(t("settings.permissions.error.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="settings-permissions-section"
      className="flex flex-col gap-6"
    >
      <div className="flex flex-col gap-1.5">
        <SettingsPageHeader title={t("settings.permissions.title")} />
        <p className="text-sm text-subtle-foreground">
          {t("settings.permissions.description")}
        </p>
      </div>

      {formError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={formError}
        />
      )}

      <SettingsCard title={t("settings.permissions.addCardTitle")}>
        <div className="flex flex-col gap-3 px-4 py-3.5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_140px]">
            <AppSelect
              value={effectiveAddScope}
              onValueChange={(value) => {
                setSelectedAddScope(value);
                setFormError(null);
              }}
              options={scopes.map((scope) => ({
                value: scope.key,
                label: scope.label,
              }))}
              placeholder={t("settings.permissions.workspacePlaceholder")}
              ariaLabel={t("settings.permissions.workspaceLabel")}
              testId="permission-rule-workspace-select"
              disabled={scopes.length === 0 || busy}
            />
            <AppSelect
              value={addEffect}
              onValueChange={(value) => setAddEffect(value)}
              options={[
                {
                  value: "allow",
                  label: t("settings.permissions.effectAllow"),
                },
                { value: "deny", label: t("settings.permissions.effectDeny") },
              ]}
              ariaLabel={t("settings.permissions.effectLabel")}
              testId="permission-rule-effect-select"
              disabled={busy}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-56 flex-1">
              <AppInputGroup>
                <AppInputGroupInput
                  type="text"
                  data-testid="permission-rule-pattern-input"
                  value={addPattern}
                  onChange={(event) => {
                    setAddPattern(event.target.value);
                    setFormError(null);
                  }}
                  onKeyDown={(event) => {
                    if (isImeComposing(event.nativeEvent)) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleAddRule();
                    }
                  }}
                  placeholder={t("settings.permissions.patternPlaceholder")}
                  aria-label={t("settings.permissions.patternLabel")}
                  className="font-mono text-sm"
                  disabled={busy}
                />
              </AppInputGroup>
            </div>
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="permission-rule-add-button"
              disabled={busy || scopes.length === 0}
              onClick={() => void handleAddRule()}
            >
              <Plus data-icon="inline-start" />
              {t("settings.permissions.addAction")}
            </Button>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title={t("settings.permissions.listCardTitle")}>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <div className="min-w-44 flex-1">
            <AppInputGroup>
              <InputGroupAddon align="inline-start" className="pl-2.5">
                <Search className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <AppInputGroupInput
                type="text"
                data-testid="permission-rule-search-input"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t("settings.permissions.searchPlaceholder")}
                aria-label={t("settings.permissions.searchPlaceholder")}
                className="pl-2 text-sm"
              />
              {searchQuery.length > 0 && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={t("sidebar.clearSearch")}
                    onClick={() => setSearchQuery("")}
                  >
                    <X className="size-3" />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </AppInputGroup>
          </div>
          <div className="w-44 shrink-0">
            <AppSelect
              value={filterScope}
              onValueChange={(value) => setFilterScope(value)}
              options={[
                {
                  value: "all",
                  label: t("settings.permissions.allWorkspaces"),
                },
                ...scopes.map((scope) => ({
                  value: scope.key,
                  label: `${scope.label} (${scope.ruleCount})`,
                })),
              ]}
              ariaLabel={t("settings.permissions.filterWorkspaceLabel")}
              testId="permission-rule-filter-workspace"
            />
          </div>
          <div className="w-32 shrink-0">
            <AppSelect
              value={filterEffect}
              onValueChange={(value) => setFilterEffect(value)}
              options={[
                { value: "all", label: t("settings.permissions.effectAll") },
                {
                  value: "allow",
                  label: t("settings.permissions.effectAllow"),
                },
                { value: "deny", label: t("settings.permissions.effectDeny") },
              ]}
              ariaLabel={t("settings.permissions.filterEffectLabel")}
              testId="permission-rule-filter-effect"
            />
          </div>
        </div>

        {filteredEntries.length === 0 ? (
          <div
            data-testid="permission-rules-empty"
            className="flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center"
          >
            <ShieldCheck className="size-5 text-subtle-foreground" />
            <p className="text-sm font-medium text-foreground">
              {t("settings.permissions.emptyTitle")}
            </p>
            <p className="text-xs text-subtle-foreground">
              {t("settings.permissions.emptyDescription")}
            </p>
          </div>
        ) : (
          filteredEntries.map((entry) => (
            <PermissionRuleRow
              key={`${entry.scopeKey}:${entry.rule.id}`}
              entry={entry}
              showScopeBadge={filterScope === "all"}
              busy={busy}
              onUpdate={handleUpdateRule}
              onDelete={handleDeleteRule}
            />
          ))
        )}
      </SettingsCard>
    </div>
  );
}
