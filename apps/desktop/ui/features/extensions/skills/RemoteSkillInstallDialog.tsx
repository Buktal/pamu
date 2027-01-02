/**
 * Structured modal dialog for online skill installation in Settings -> Skills:
 * switches cleanly between `skills.sh` directory search + one-click install and
 * GitHub/GitLab repository URL / `owner/repo` (+ optional branch & subpath) installation.
 */
import type { RemoteSkillCatalogItem } from "@pamu/contracts";
import { AlertCircle, Download, Search, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { handleImeSafeSearchEscape } from "@/lib/ime";
import {
  formatSkillInstallCount,
  type RemoteSkillInstallMode,
  type RemoteSkillRepoInput,
  useRemoteSkillRepoForm,
  useRemoteSkillSearch,
} from "./useRemoteSkillInstall";

export interface RemoteSkillInstallDialogProps {
  mode: RemoteSkillInstallMode | null;
  onModeChange: (mode: RemoteSkillInstallMode) => void;
  targetScopeLabel: string;
  busy?: boolean;
  installingItemId?: string | null;
  onClose: () => void;
  onInstallDirectoryItem: (item: RemoteSkillCatalogItem) => void;
  onInstallRepository: (input: RemoteSkillRepoInput) => void;
}

// Renders the `skills.sh` keyword search form and flat hairline-divided result rows.
function DirectorySearchPanel({
  open,
  busy,
  installingItemId,
  onInstallDirectoryItem,
}: {
  open: boolean;
  busy: boolean;
  installingItemId: string | null;
  onInstallDirectoryItem: (item: RemoteSkillCatalogItem) => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const search = useRemoteSkillSearch(open, t);

  return (
    <div className="space-y-3.5" data-testid="remote-skill-directory-panel">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void search.runSearch();
        }}
      >
        <AppInputGroup className="h-8 flex-1 rounded-lg border-input-border bg-input hover:border-input-border-hover">
          <InputGroupAddon align="inline-start">
            <Search className="size-4 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={inputRef}
            type="text"
            role="searchbox"
            spellCheck={false}
            autoComplete="off"
            data-testid="remote-skill-search-input"
            value={search.query}
            onChange={(event) => search.setQuery(event.target.value)}
            onKeyDown={(event) =>
              handleImeSafeSearchEscape(event, search.query, search.clearSearch)
            }
            placeholder={t("remoteSkills.searchPlaceholder")}
            aria-label={t("remoteSkills.searchAriaLabel")}
          />
          {search.query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("extensions.clearSearch")}
                onClick={() => {
                  search.clearSearch();
                  inputRef.current?.focus();
                }}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
        <Button
          type="submit"
          variant="outline"
          size="lg"
          disabled={search.searching || search.query.trim().length === 0}
          data-testid="remote-skill-search-submit"
        >
          {search.searching && <AppSpinner data-icon="inline-start" />}
          {t("remoteSkills.searchButton")}
        </Button>
      </form>

      {search.errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          icon={<AlertCircle />}
          description={search.errorMessage}
          data-testid="remote-skill-search-error"
        />
      )}

      {search.items.length > 0 ? (
        <div className="space-y-2">
          <ul
            data-testid="remote-skill-results-list"
            className="divide-y divide-border-subtle border-y border-border-subtle"
          >
            {search.items.map((item) => {
              const isInstalling = installingItemId === item.id;
              return (
                <li
                  key={item.id}
                  data-testid={`remote-skill-result-${item.id}`}
                  className="flex items-center justify-between gap-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="truncate text-base font-medium text-foreground">
                        {item.name}
                      </span>
                      <span className="truncate font-mono text-xs text-subtle-foreground">
                        {item.source}
                      </span>
                      {item.installs !== null && (
                        <span className="text-xs tabular-nums text-subtle-foreground">
                          {t("remoteSkills.installsCount", {
                            count: formatSkillInstallCount(item.installs),
                          })}
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p className="m-0 mt-0.5 truncate text-sm text-subtle-foreground">
                        {item.description}
                      </p>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    data-testid={`remote-skill-install-${item.id}`}
                    onClick={() => onInstallDirectoryItem(item)}
                  >
                    {isInstalling ? (
                      <AppSpinner data-icon="inline-start" />
                    ) : (
                      <Download data-icon="inline-start" />
                    )}
                    {isInstalling
                      ? t("remoteSkills.installingButton")
                      : t("remoteSkills.installButton")}
                  </Button>
                </li>
              );
            })}
          </ul>
          {search.truncated && (
            <p className="m-0 text-xs text-subtle-foreground">
              {t("remoteSkills.searchTruncated", {
                count: search.items.length,
              })}
            </p>
          )}
        </div>
      ) : (
        !search.searching &&
        !search.errorMessage && (
          <p
            data-testid="remote-skill-search-placeholder-state"
            className="m-0 py-8 text-center text-sm text-subtle-foreground"
          >
            {search.hasSearched
              ? t("remoteSkills.searchEmpty")
              : t("remoteSkills.searchPrompt")}
          </p>
        )
      )}
    </div>
  );
}

// Renders the flat GitHub/GitLab repository URL / `owner/repo` + optional ref & subpath form.
function RepositoryInstallPanel({
  formId,
  source,
  gitRef,
  subpath,
  validationError,
  busy,
  onSourceChange,
  onGitRefChange,
  onSubpathChange,
  onSubmit,
}: {
  formId: string;
  source: string;
  gitRef: string;
  subpath: string;
  validationError: string | null;
  busy: boolean;
  onSourceChange: (value: string) => void;
  onGitRefChange: (value: string) => void;
  onSubpathChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();

  return (
    <form
      id={formId}
      data-testid="remote-skill-repo-form"
      className="space-y-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <FormField data-invalid={validationError ? "true" : undefined}>
        <FormFieldLabel>{t("remoteSkills.sourceLabel")}</FormFieldLabel>
        <Input
          type="text"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          data-testid="remote-skill-repo-source-input"
          value={source}
          onChange={(event) => onSourceChange(event.target.value)}
          placeholder={t("remoteSkills.sourcePlaceholder")}
          className="h-8 rounded-lg"
        />
        <FormFieldDescription>
          {t("remoteSkills.sourceHint")}
        </FormFieldDescription>
        {validationError && <FormFieldError>{validationError}</FormFieldError>}
      </FormField>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField>
          <FormFieldLabel>{t("remoteSkills.refLabel")}</FormFieldLabel>
          <Input
            type="text"
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            data-testid="remote-skill-repo-ref-input"
            value={gitRef}
            onChange={(event) => onGitRefChange(event.target.value)}
            placeholder={t("remoteSkills.refPlaceholder")}
            className="h-8 rounded-lg"
          />
        </FormField>

        <FormField>
          <FormFieldLabel>{t("remoteSkills.subpathLabel")}</FormFieldLabel>
          <Input
            type="text"
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            data-testid="remote-skill-repo-subpath-input"
            value={subpath}
            onChange={(event) => onSubpathChange(event.target.value)}
            placeholder={t("remoteSkills.subpathPlaceholder")}
            className="h-8 rounded-lg"
          />
        </FormField>
      </div>
    </form>
  );
}

// Structured online skill installation dialog supporting both `skills.sh` search and GitHub/GitLab URLs.
export function RemoteSkillInstallDialog({
  mode,
  onModeChange,
  targetScopeLabel,
  busy = false,
  installingItemId = null,
  onClose,
  onInstallDirectoryItem,
  onInstallRepository,
}: RemoteSkillInstallDialogProps) {
  const { t } = useTranslation();
  const open = mode !== null;
  const activeMode: RemoteSkillInstallMode = mode ?? "directory";
  const repoForm = useRemoteSkillRepoForm(open);
  const formId = "remote-skill-repo-install-form";

  const handleSubmitRepo = () => {
    const trimmedSource = repoForm.source.trim();
    if (!trimmedSource) {
      repoForm.setValidationError(t("remoteSkills.sourceRequired"));
      return;
    }
    onInstallRepository({
      source: trimmedSource,
      gitRef: repoForm.gitRef.trim() || null,
      subpath: repoForm.subpath.trim() || null,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <AppDialogContent
        data-testid="remote-skill-install-dialog"
        className="flex max-h-[min(82vh,640px)] max-w-xl flex-col gap-0 overflow-hidden p-0"
      >
        <AppDialogHeader flush>
          <AppDialogTitle>{t("remoteSkills.dialogTitle")}</AppDialogTitle>
        </AppDialogHeader>

        <AppDialogBody className="space-y-4 px-5 py-4 [scrollbar-gutter:auto]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl<RemoteSkillInstallMode>
              value={activeMode}
              onValueChange={onModeChange}
              variant="recessed"
              size="sm"
              disabled={busy}
              ariaLabel={t("remoteSkills.dialogTitle")}
              testId="remote-skill-mode-switch"
              options={[
                {
                  value: "directory",
                  label: t("remoteSkills.tabDirectory"),
                  testId: "remote-skill-mode-directory",
                },
                {
                  value: "repository",
                  label: t("remoteSkills.tabRepository"),
                  testId: "remote-skill-mode-repository",
                },
              ]}
            />
            <span className="text-xs text-subtle-foreground">
              {targetScopeLabel}
            </span>
          </div>

          {activeMode === "directory" ? (
            <DirectorySearchPanel
              open={open}
              busy={busy}
              installingItemId={installingItemId}
              onInstallDirectoryItem={onInstallDirectoryItem}
            />
          ) : (
            <RepositoryInstallPanel
              formId={formId}
              source={repoForm.source}
              gitRef={repoForm.gitRef}
              subpath={repoForm.subpath}
              validationError={repoForm.validationError}
              busy={busy}
              onSourceChange={repoForm.setSource}
              onGitRefChange={repoForm.setGitRef}
              onSubpathChange={repoForm.setSubpath}
              onSubmit={handleSubmitRepo}
            />
          )}
        </AppDialogBody>

        {activeMode === "repository" && (
          <AppDialogFooter flush={false}>
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={busy}
              data-testid="remote-skill-repo-cancel"
              onClick={onClose}
            >
              {t("remoteSkills.cancel")}
            </Button>
            <Button
              type="submit"
              form={formId}
              variant="default"
              size="lg"
              disabled={busy || repoForm.source.trim().length === 0}
              data-testid="remote-skill-repo-submit"
            >
              {busy && <AppSpinner data-icon="inline-start" />}
              {t("remoteSkills.submitInstall")}
            </Button>
          </AppDialogFooter>
        )}
      </AppDialogContent>
    </Dialog>
  );
}
