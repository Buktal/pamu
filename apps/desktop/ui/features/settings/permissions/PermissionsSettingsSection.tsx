/**
 * Settings -> Permissions page: flat per-workspace command allow and deny rule manager.
 * Rules are keyed by canonical repository root (shared across Git worktrees) and take effect immediately.
 */

import type { CommandRuleEffect } from "@pamu/contracts";
import { Plus, Search, ShieldBan, ShieldCheck, X } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  isSubmitEnterBlocked,
  shouldSuppressImeKeyEvent,
} from "@/lib/ime";
import { useSettingsStore, useWorkspacesQuery } from "@/state";
import { PermissionRuleRow } from "./PermissionRuleRow";
import {
  buildWorkspaceRuleScopes,
  type CommandRuleEffectFilter,
  filterWorkspaceCommandRules,
  formatCommandRulePatternError,
  validateCommandRulePattern,
} from "./permissionRulesModel";

// Renders the single-row composer card for adding a workspace command allow/deny rule.
function PermissionRuleAddCard({
  scopes,
  effectiveAddScope,
  addEffect,
  addPattern,
  addValidationError,
  canAddRule,
  busy,
  onAddScopeChange,
  onAddEffectChange,
  onAddPatternChange,
  onAddRule,
}: {
  scopes: ReturnType<typeof buildWorkspaceRuleScopes>;
  effectiveAddScope: string;
  addEffect: CommandRuleEffect;
  addPattern: string;
  addValidationError: string | null;
  canAddRule: boolean;
  busy: boolean;
  onAddScopeChange: (scope: string) => void;
  onAddEffectChange: (effect: CommandRuleEffect) => void;
  onAddPatternChange: (pattern: string) => void;
  onAddRule: () => void;
}) {
  const { t } = useTranslation();
  const patternErrorId = useId();
  const imeGuardRef = useRef(createImeCompositionGuard());

  return (
    <SettingsCard divided={false}>
      <div className="flex flex-col gap-2 px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            variant="recessed"
            size="sm"
            value={addEffect}
            disabled={busy}
            ariaLabel={t("settings.permissions.effectLabel")}
            testId="permission-rule-effect-select"
            onValueChange={onAddEffectChange}
            options={[
              {
                value: "allow",
                label: t("settings.permissions.effectAllow"),
                icon: <ShieldCheck />,
              },
              {
                value: "deny",
                label: t("settings.permissions.effectDeny"),
                icon: <ShieldBan />,
              },
            ]}
          />

          <div className="min-w-52 flex-1">
            <AppInputGroup>
              <AppInputGroupInput
                type="text"
                data-testid="permission-rule-pattern-input"
                value={addPattern}
                aria-invalid={addValidationError ? true : undefined}
                aria-describedby={
                  addValidationError ? patternErrorId : undefined
                }
                onChange={(event) => onAddPatternChange(event.target.value)}
                onCompositionStart={() =>
                  imeGuardRef.current.onCompositionStart()
                }
                onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
                onKeyDown={(event) => {
                  if (shouldSuppressImeKeyEvent(event, imeGuardRef.current)) {
                    return;
                  }
                  if (event.key === "Enter") {
                    if (
                      isSubmitEnterBlocked(
                        event.nativeEvent,
                        imeGuardRef.current,
                      )
                    ) {
                      return;
                    }
                    event.preventDefault();
                    onAddRule();
                  }
                }}
                placeholder={t("settings.permissions.patternPlaceholder")}
                aria-label={t("settings.permissions.patternLabel")}
                className="font-mono text-sm"
                disabled={busy}
              />
            </AppInputGroup>
          </div>

          <div className="w-40 shrink-0">
            <AppSelect
              value={effectiveAddScope}
              onValueChange={onAddScopeChange}
              options={scopes.map((scope) => ({
                value: scope.key,
                label: scope.label,
              }))}
              placeholder={t("settings.permissions.workspacePlaceholder")}
              ariaLabel={t("settings.permissions.workspaceLabel")}
              testId="permission-rule-workspace-select"
              triggerClassName="w-full"
              disabled={scopes.length === 0 || busy}
            />
          </div>

          <Button
            type="button"
            variant={canAddRule ? "default" : "outline"}
            size="lg"
            data-testid="permission-rule-add-button"
            disabled={busy || scopes.length === 0}
            onClick={onAddRule}
          >
            <Plus data-icon="inline-start" />
            {t("settings.permissions.addAction")}
          </Button>
        </div>

        {addValidationError && (
          <p
            id={patternErrorId}
            role="alert"
            className="m-0 text-xs text-destructive-surface-foreground"
          >
            {addValidationError}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}

// Renders the saved-rules resource section with inline filters and flat rule rows.
function PermissionRuleListSection({
  totalRuleCount,
  searchQuery,
  effectiveFilterScope,
  filterEffect,
  scopes,
  filteredEntries,
  editingRuleKey,
  busy,
  onSearchChange,
  onFilterScopeChange,
  onFilterEffectChange,
  onClearFilters,
  onEditingRuleKeyChange,
  onUpdate,
  onDelete,
}: {
  totalRuleCount: number;
  searchQuery: string;
  effectiveFilterScope: string;
  filterEffect: CommandRuleEffectFilter;
  scopes: ReturnType<typeof buildWorkspaceRuleScopes>;
  filteredEntries: ReturnType<typeof filterWorkspaceCommandRules>;
  editingRuleKey: string | null;
  busy: boolean;
  onSearchChange: (q: string) => void;
  onFilterScopeChange: (s: string) => void;
  onFilterEffectChange: (e: CommandRuleEffectFilter) => void;
  onClearFilters: () => void;
  onEditingRuleKeyChange: (k: string | null) => void;
  onUpdate: (
    scopeKey: string,
    ruleId: string,
    createdAt: number,
    nextEffect: CommandRuleEffect,
    nextPattern: string,
  ) => Promise<boolean>;
  onDelete: (scopeKey: string, ruleId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const searchImeGuardRef = useRef(createImeCompositionGuard());

  return (
    <section className="flex flex-col gap-3">
      <SettingsResourceGroupHeader
        title={t("settings.permissions.listCardTitle")}
        count={totalRuleCount}
      />

      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-44 flex-1">
          <AppInputGroup>
            <InputGroupAddon align="inline-start" className="pl-2.5">
              <Search className="size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              type="text"
              role="searchbox"
              spellCheck={false}
              autoComplete="off"
              data-testid="permission-rule-search-input"
              value={searchQuery}
              onChange={(event) => onSearchChange(event.target.value)}
              onCompositionStart={() =>
                searchImeGuardRef.current.onCompositionStart()
              }
              onCompositionEnd={() =>
                searchImeGuardRef.current.onCompositionEnd()
              }
              onKeyDown={(event) =>
                handleImeSafeSearchEscape(
                  event,
                  searchQuery,
                  () => onSearchChange(""),
                  searchImeGuardRef.current,
                )
              }
              placeholder={t("settings.permissions.searchPlaceholder")}
              aria-label={t("settings.permissions.searchPlaceholder")}
              className="pl-2 text-sm"
            />
            {searchQuery.length > 0 && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("settings.permissions.clearSearch")}
                  onClick={() => onSearchChange("")}
                >
                  <X className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </AppInputGroup>
        </div>

        {scopes.length > 1 && (
          <div className="w-44 shrink-0">
            <AppSelect
              value={effectiveFilterScope}
              onValueChange={onFilterScopeChange}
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
              triggerClassName="w-full"
            />
          </div>
        )}

        <SegmentedControl
          variant="recessed"
          size="sm"
          value={filterEffect}
          ariaLabel={t("settings.permissions.filterEffectLabel")}
          testId="permission-rule-filter-effect"
          onValueChange={onFilterEffectChange}
          options={[
            { value: "all", label: t("settings.permissions.effectAll") },
            { value: "allow", label: t("settings.permissions.effectAllow") },
            { value: "deny", label: t("settings.permissions.effectDeny") },
          ]}
        />
      </div>

      <SettingsCard>
        {filteredEntries.length === 0 ? (
          <div
            data-testid="permission-rules-no-matches"
            className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center"
          >
            <p className="m-0 text-sm text-muted-foreground">
              {t("settings.permissions.noMatchesTitle")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="permission-rules-clear-filters"
              onClick={onClearFilters}
            >
              {t("settings.permissions.clearFilters")}
            </Button>
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const rowKey = `${entry.scopeKey}:${entry.rule.id}`;
            return (
              <PermissionRuleRow
                key={rowKey}
                entry={entry}
                showScopeBadge={effectiveFilterScope === "all"}
                editing={editingRuleKey === rowKey}
                onEditingChange={(next) =>
                  onEditingRuleKeyChange(next ? rowKey : null)
                }
                busy={busy}
                onUpdate={onUpdate}
                onDelete={onDelete}
              />
            );
          })
        )}
      </SettingsCard>
    </section>
  );
}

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
  const [addValidationError, setAddValidationError] = useState<string | null>(
    null,
  );
  const [editingRuleKey, setEditingRuleKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const effectiveAddScope = scopes.some(
    (scope) => scope.key === selectedAddScope,
  )
    ? selectedAddScope
    : (scopes[0]?.key ?? "");
  const effectiveFilterScope =
    filterScope === "all" || scopes.some((scope) => scope.key === filterScope)
      ? filterScope
      : "all";
  const totalRuleCount = useMemo(
    () =>
      Object.values(rulesByWorkspace).reduce(
        (sum, list) => sum + list.length,
        0,
      ),
    [rulesByWorkspace],
  );
  const filteredEntries = useMemo(
    () =>
      filterWorkspaceCommandRules(rulesByWorkspace, workspaces, {
        scopeKey: effectiveFilterScope,
        effect: filterEffect,
        query: searchQuery,
      }),
    [
      rulesByWorkspace,
      workspaces,
      effectiveFilterScope,
      filterEffect,
      searchQuery,
    ],
  );
  const activeEditingRuleKey =
    editingRuleKey !== null &&
    filteredEntries.some(
      (entry) => `${entry.scopeKey}:${entry.rule.id}` === editingRuleKey,
    )
      ? editingRuleKey
      : null;
  const canAddRule =
    addPattern.trim().length > 0 &&
    scopes.length > 0 &&
    activeEditingRuleKey === null;

  const clearFilters = () => {
    setSearchQuery("");
    setFilterScope("all");
    setFilterEffect("all");
    setEditingRuleKey(null);
  };

  const handleAddRule = async () => {
    if (busyRef.current) return;
    if (!effectiveAddScope) {
      setAddValidationError(t("settings.permissions.error.noWorkspace"));
      return;
    }
    const validationError = validateCommandRulePattern(addPattern);
    if (validationError) {
      setAddValidationError(formatCommandRulePatternError(validationError, t));
      return;
    }
    setAddValidationError(null);
    setFormError(null);
    busyRef.current = true;
    setBusy(true);
    try {
      const ok = await upsertRule(effectiveAddScope, {
        id: crypto.randomUUID(),
        effect: addEffect,
        pattern: addPattern.trim(),
        createdAt: Date.now(),
      });
      if (ok) {
        setAddPattern("");
      } else {
        setFormError(t("settings.permissions.error.saveFailed"));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleUpdateRule = async (
    scopeKey: string,
    ruleId: string,
    createdAt: number,
    nextEffect: CommandRuleEffect,
    nextPattern: string,
  ): Promise<boolean> => {
    if (busyRef.current) return false;
    setFormError(null);
    busyRef.current = true;
    setBusy(true);
    try {
      return await upsertRule(scopeKey, {
        id: ruleId,
        effect: nextEffect,
        pattern: nextPattern,
        createdAt,
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleDeleteRule = async (scopeKey: string, ruleId: string) => {
    if (busyRef.current) return;
    setFormError(null);
    busyRef.current = true;
    setBusy(true);
    try {
      const ok = await deleteRule(scopeKey, ruleId);
      if (!ok) {
        setFormError(t("settings.permissions.error.saveFailed"));
      } else if (editingRuleKey === `${scopeKey}:${ruleId}`) {
        setEditingRuleKey(null);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="settings-permissions-section"
      className="flex flex-col gap-6"
    >
      <SettingsPageHeader title={t("settings.permissions.title")} />

      {formError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={formError}
        />
      )}

      <div className="flex flex-col gap-6">
        <PermissionRuleAddCard
          scopes={scopes}
          effectiveAddScope={effectiveAddScope}
          addEffect={addEffect}
          addPattern={addPattern}
          addValidationError={addValidationError}
          canAddRule={canAddRule}
          busy={busy}
          onAddScopeChange={(value) => {
            setSelectedAddScope(value);
            setAddValidationError(null);
            setFormError(null);
          }}
          onAddEffectChange={setAddEffect}
          onAddPatternChange={(value) => {
            setAddPattern(value);
            setAddValidationError(null);
            setFormError(null);
          }}
          onAddRule={() => void handleAddRule()}
        />

        {totalRuleCount === 0 ? (
          <div
            data-testid="permission-rules-empty"
            className="flex flex-col items-center justify-center gap-1 py-10 text-center"
          >
            <p className="m-0 text-sm font-medium text-muted-foreground">
              {t("settings.permissions.emptyTitle")}
            </p>
            <p className="m-0 text-xs text-subtle-foreground">
              {t("settings.permissions.emptyDescription")}
            </p>
          </div>
        ) : (
          <PermissionRuleListSection
            totalRuleCount={totalRuleCount}
            searchQuery={searchQuery}
            effectiveFilterScope={effectiveFilterScope}
            filterEffect={filterEffect}
            scopes={scopes}
            filteredEntries={filteredEntries}
            editingRuleKey={activeEditingRuleKey}
            busy={busy}
            onSearchChange={(q) => {
              setSearchQuery(q);
              setEditingRuleKey(null);
            }}
            onFilterScopeChange={(s) => {
              setFilterScope(s);
              setEditingRuleKey(null);
            }}
            onFilterEffectChange={(e) => {
              setFilterEffect(e);
              setEditingRuleKey(null);
            }}
            onClearFilters={clearFilters}
            onEditingRuleKeyChange={setEditingRuleKey}
            onUpdate={handleUpdateRule}
            onDelete={handleDeleteRule}
          />
        )}
      </div>
    </div>
  );
}
