/**
 * Accessibility unit tests for `FormField` React context ARIA wiring, `useFormFieldA11y`,
 * `Input`, `AppTextarea`, all six `FormFieldError` consumers, and previously placeholder-only
 * inputs in `ExternalMcpFormDialog`, `ProviderModelsQuickAdd`, and `PptxElementActionBar`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { appButtonVariants } from "@/components/Button";
import { PptxElementActionBar } from "@/components/document-preview/PptxElementActionBar";
import {
  AppCheckbox,
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  AppTextarea,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
  useFormFieldA11y,
} from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ExternalMcpFormDialogBody } from "@/features/extensions/mcp/ExternalMcpFormDialog";
import { createEmptyExternalMcpDraft } from "@/features/extensions/mcp/mcpHelpers";
import { ProviderConfigFields } from "@/features/providers/config/ProviderConfigFields";
import { ProviderExecutableField } from "@/features/providers/config/ProviderExecutableField";
import {
  createInitialAddDraft,
  createInstanceFormDraft,
} from "@/features/providers/config/providerFieldSchema";
import { AddProviderInstanceDialogBody } from "@/features/providers/dialogs/AddProviderInstanceDialog";
import { CustomModelInlineEditor } from "@/features/providers/models/CustomModelInlineEditor";
import { ProviderModelsQuickAdd } from "@/features/providers/models/ProviderModelsQuickAdd";
import { OutboundProxyCustomFields } from "@/features/settings/general/OutboundProxyCustomFields";
import { PermissionRuleRow } from "@/features/settings/permissions/PermissionRuleRow";
import { PermissionRuleAddCard } from "@/features/settings/permissions/PermissionsSettingsSection";
import { GitCreateBranchDialogBody } from "@/features/workspace/git-workflow/GitCreateBranchDialog";
import i18n from "@/i18n";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>{node}</I18nextProvider>,
  );
}

function extractAttr(tagHtml: string, attr: string): string | null {
  const match = new RegExp(`${attr}="([^"]+)"`).exec(tagHtml);
  return match?.[1] ?? null;
}

function extractTagByTestId(html: string, testId: string): string {
  const escaped = testId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<[^>]*data-testid="${escaped}"[^>]*>`).exec(html);
  if (!match) {
    throw new Error(
      `Expected element with data-testid="${testId}" in:\n${html}`,
    );
  }
  return match[0];
}

function CustomHookControl() {
  const a11y = useFormFieldA11y({ "aria-describedby": "caller-note" });
  return <input data-testid="custom-hook-control" {...a11y} />;
}

afterEach(async () => {
  await i18n.changeLanguage("en-US");
});

describe("FormField React context ARIA wiring", () => {
  test("auto-wires id, htmlFor, aria-describedby, and aria-invalid for Input and AppTextarea", () => {
    const html = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Endpoint URL</FormFieldLabel>
        <Input data-testid="ctx-input" />
        <FormFieldDescription data-testid="ctx-desc">
          Must start with https://
        </FormFieldDescription>
        <FormFieldError data-testid="ctx-err">Invalid URL</FormFieldError>
      </FormField>,
    );

    const labelMatch = /<label[^>]*>/.exec(html);
    expect(labelMatch).not.toBeNull();
    const labelFor = extractAttr(labelMatch?.[0] ?? "", "for");
    const inputTag = extractTagByTestId(html, "ctx-input");
    const descTag = extractTagByTestId(html, "ctx-desc");
    const errTag = extractTagByTestId(html, "ctx-err");

    const inputId = extractAttr(inputTag, "id");
    const descId = extractAttr(descTag, "id");
    const errId = extractAttr(errTag, "id");
    const describedBy = extractAttr(inputTag, "aria-describedby");

    expect(labelFor).toBeTruthy();
    expect(inputId).toBe(labelFor);
    expect(descId).toBeTruthy();
    expect(errId).toBeTruthy();
    expect(describedBy).toBe(`${descId} ${errId}`);
    expect(extractAttr(inputTag, "aria-invalid")).toBe("true");
    // Omit role="alert" on FormFieldError when already linked via aria-describedby inside FormField,
    // while keeping a polite atomic live region so bound-control errors still announce on focus.
    expect(errTag).not.toContain('role="alert"');
    expect(extractAttr(errTag, "aria-live")).toBe("polite");
    expect(extractAttr(errTag, "aria-atomic")).toBe("true");

    const textareaHtml = renderToStaticMarkup(
      <FormField data-invalid={true}>
        <FormFieldLabel>Notes</FormFieldLabel>
        <AppTextarea data-testid="ctx-textarea" />
        <FormFieldError data-testid="ctx-textarea-err">Required</FormFieldError>
      </FormField>,
    );
    const textareaTag = extractTagByTestId(textareaHtml, "ctx-textarea");
    const textareaErrTag = extractTagByTestId(textareaHtml, "ctx-textarea-err");
    expect(extractAttr(textareaTag, "id")).toBeTruthy();
    expect(extractAttr(textareaTag, "aria-invalid")).toBe("true");
    expect(extractAttr(textareaTag, "aria-describedby")).toBe(
      extractAttr(textareaErrTag, "id"),
    );
  });

  test("preserves explicit caller id/htmlFor overrides and merges caller aria-describedby tokens", () => {
    const html = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel htmlFor="explicit-id">Custom</FormFieldLabel>
        <Input
          id="explicit-id"
          data-testid="explicit-input"
          aria-describedby="extra-hint"
        />
        <FormFieldDescription id="explicit-desc">
          Context hint
        </FormFieldDescription>
      </FormField>,
    );

    const inputTag = extractTagByTestId(html, "explicit-input");
    expect(html).toContain('for="explicit-id"');
    expect(extractAttr(inputTag, "id")).toBe("explicit-id");
    expect(extractAttr(inputTag, "aria-describedby")).toBe(
      "explicit-desc extra-hint",
    );
    expect(extractAttr(inputTag, "aria-invalid")).toBeNull();

    const hookHtml = renderToStaticMarkup(
      <FormField>
        <CustomHookControl />
        <FormFieldDescription id="hook-desc">Hook hint</FormFieldDescription>
      </FormField>,
    );
    const hookInput = extractTagByTestId(hookHtml, "custom-hook-control");
    expect(extractAttr(hookInput, "aria-describedby")).toBe(
      "hook-desc caller-note",
    );
  });

  test("standalone FormFieldError keeps role=alert by default and honors explicit role override", () => {
    const standaloneHtml = renderToStaticMarkup(
      <FormFieldError data-testid="standalone-err">
        Form failure
      </FormFieldError>,
    );
    expect(extractTagByTestId(standaloneHtml, "standalone-err")).toContain(
      'role="alert"',
    );

    const politeHtml = renderToStaticMarkup(
      <FormFieldError
        id="polite-err"
        role="status"
        aria-live="polite"
        data-testid="polite-err-el"
      >
        Summary error
      </FormFieldError>,
    );
    const politeTag = extractTagByTestId(politeHtml, "polite-err-el");
    expect(politeTag).toContain('id="polite-err"');
    expect(politeTag).toContain('role="status"');
    expect(politeTag).toContain('aria-live="polite"');
  });

  test("wires AppSelect, AppCheckbox, and ToggleSwitch inside FormField and avoids duplicate IDs", () => {
    const selectHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Scope</FormFieldLabel>
        <AppSelect
          value="all"
          onValueChange={() => {}}
          ariaLabel="Scope"
          testId="ctx-select"
          options={[
            {
              value: "all",
              label: "All workspaces",
              trailing: <span data-testid="opt-trailing">42</span>,
            },
          ]}
        />
        <FormFieldDescription data-testid="ctx-select-desc">
          Filter scope
        </FormFieldDescription>
      </FormField>,
    );
    const selectLabelFor = extractAttr(
      /<label[^>]*>/.exec(selectHtml)?.[0] ?? "",
      "for",
    );
    const selectTrigger = extractTagByTestId(selectHtml, "ctx-select");
    const selectDesc = extractTagByTestId(selectHtml, "ctx-select-desc");
    expect(extractAttr(selectTrigger, "id")).toBe(selectLabelFor);
    expect(extractAttr(selectTrigger, "aria-describedby")).toBe(
      extractAttr(selectDesc, "id"),
    );
    // Closed trigger renders plain label without injecting trailing popup count.
    expect(selectHtml).not.toContain('data-testid="opt-trailing"');

    const checkboxHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Accept</FormFieldLabel>
        <AppCheckbox data-testid="ctx-checkbox" />
        <FormFieldDescription data-testid="ctx-checkbox-desc">
          Must accept terms
        </FormFieldDescription>
        <FormFieldError data-testid="ctx-checkbox-err">Required</FormFieldError>
      </FormField>,
    );
    const checkboxLabelFor = extractAttr(
      /<label[^>]*>/.exec(checkboxHtml)?.[0] ?? "",
      "for",
    );
    const checkboxTag = extractTagByTestId(checkboxHtml, "ctx-checkbox");
    const checkboxDesc = extractTagByTestId(checkboxHtml, "ctx-checkbox-desc");
    const checkboxErr = extractTagByTestId(checkboxHtml, "ctx-checkbox-err");
    // Base UI forwards `id` to the native labelable <input> while keeping ARIA attrs on the root control.
    expect(checkboxLabelFor).toBeTruthy();
    expect(checkboxHtml).toContain(`id="${checkboxLabelFor}"`);
    expect(extractAttr(checkboxTag, "aria-describedby")).toBe(
      `${extractAttr(checkboxDesc, "id")} ${extractAttr(checkboxErr, "id")}`,
    );
    expect(extractAttr(checkboxTag, "aria-invalid")).toBe("true");

    const switchHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Enabled</FormFieldLabel>
        <ToggleSwitch
          checked={false}
          onCheckedChange={() => {}}
          ariaLabel="Enabled"
          testId="ctx-switch"
        />
        <FormFieldDescription data-testid="ctx-switch-desc">
          Turns feature on
        </FormFieldDescription>
        <FormFieldError data-testid="ctx-switch-err">Blocked</FormFieldError>
      </FormField>,
    );
    const switchLabelFor = extractAttr(
      /<label[^>]*>/.exec(switchHtml)?.[0] ?? "",
      "for",
    );
    const switchTag = extractTagByTestId(switchHtml, "ctx-switch");
    const switchDesc = extractTagByTestId(switchHtml, "ctx-switch-desc");
    const switchErr = extractTagByTestId(switchHtml, "ctx-switch-err");
    expect(switchLabelFor).toBeTruthy();
    expect(switchHtml).toContain(`id="${switchLabelFor}"`);
    expect(extractAttr(switchTag, "aria-describedby")).toBe(
      `${extractAttr(switchDesc, "id")} ${extractAttr(switchErr, "id")}`,
    );
    expect(extractAttr(switchTag, "aria-invalid")).toBe("true");

    const nonControlHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Proxy mode</FormFieldLabel>
        <SegmentedControl
          value="system"
          onValueChange={() => {}}
          ariaLabel="Proxy mode"
          options={[{ value: "system", label: "System" }]}
        />
        <FormFieldError data-testid="non-control-err">
          Invalid proxy
        </FormFieldError>
      </FormField>,
    );
    const nonControlLabel = /<label[^>]*>/.exec(nonControlHtml)?.[0] ?? "";
    expect(extractAttr(nonControlLabel, "for")).toBeNull();
    expect(extractTagByTestId(nonControlHtml, "non-control-err")).toContain(
      'role="alert"',
    );

    const multiHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Pair</FormFieldLabel>
        <Input data-testid="pair-1" />
        <Input data-testid="pair-2" />
      </FormField>,
    );
    const id1 = extractAttr(extractTagByTestId(multiHtml, "pair-1"), "id");
    const id2 = extractAttr(extractTagByTestId(multiHtml, "pair-2"), "id");
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);
  });
});

describe("FormFieldError consumers and accessible naming", () => {
  test("ProviderConfigFields links invalid OpenCode serverUrl input to FormFieldError", () => {
    const opencodeInst = createDefaultBuiltinInstances().opencode;
    if (!opencodeInst) throw new Error("expected default opencode instance");
    const draft = {
      ...createInstanceFormDraft(opencodeInst),
      serverUrl: "not-a-url",
    };

    const html = renderWithI18n(
      <ProviderConfigFields
        providerKind="opencode"
        draft={draft}
        hostActionsAvailable={false}
        saving={false}
        urlInvalid={true}
        onDraftChange={() => {}}
        onBrowseDirectory={async () => null}
      />,
    );

    const urlInput = extractTagByTestId(html, "opencode-server-url-input");
    const errMatch = /<div[^>]*data-slot="field-error"[^>]*>/.exec(html);
    expect(errMatch).not.toBeNull();
    const errId = extractAttr(errMatch?.[0] ?? "", "id");

    expect(extractAttr(urlInput, "aria-invalid")).toBe("true");
    expect(extractAttr(urlInput, "aria-describedby")).toBe(errId);
  });

  test("ProviderExecutableField links invalid ACP commandPath input to FormFieldError", () => {
    const baseInst = createDefaultBuiltinInstances().claude;
    if (!baseInst) throw new Error("expected default claude instance");
    const draft = { ...createInstanceFormDraft(baseInst), commandPath: "" };

    const html = renderWithI18n(
      <ProviderExecutableField
        providerKind="acp"
        draft={draft}
        placeholderWindowsKey="provider.acpPathWindows"
        placeholderUnixKey="provider.acpPathUnix"
        invalid={true}
        disabled={false}
        hostActionsAvailable={false}
        onDraftChange={() => {}}
        onBrowseExecutable={async () => null}
      />,
    );

    const cmdInput = extractTagByTestId(html, "provider-path-input");
    const errMatch = /<div[^>]*data-slot="field-error"[^>]*>/.exec(html);
    expect(errMatch).not.toBeNull();
    const errId = extractAttr(errMatch?.[0] ?? "", "id");

    expect(extractAttr(cmdInput, "aria-invalid")).toBe("true");
    expect(extractAttr(cmdInput, "aria-describedby")).toBe(errId);
  });

  test("ProviderModelsQuickAdd provides sr-only FormFieldLabel and links FormFieldError", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderWithI18n(
      <ProviderModelsQuickAdd
        inputRef={createRef<HTMLInputElement>()}
        value=""
        error="emptyId"
        saving={false}
        onChange={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );

    const labelMatch =
      /<label[^>]*class="[^"]*sr-only[^"]*"[^>]*>([^<]+)<\/label>/.exec(html);
    expect(labelMatch).not.toBeNull();
    const labelFor = extractAttr(labelMatch?.[0] ?? "", "for");
    expect(labelMatch?.[1]).toBe("Model ID");

    const inputTag = extractTagByTestId(html, "custom-model-input");
    const errTag = extractTagByTestId(html, "custom-model-quick-add-error");
    const errId = extractAttr(errTag, "id");

    expect(extractAttr(inputTag, "id")).toBe(labelFor);
    expect(extractAttr(inputTag, "aria-invalid")).toBe("true");
    expect(extractAttr(inputTag, "aria-describedby")).toBe(errId);
  });

  test("AddProviderInstanceDialogBody links form-level validation error to offending input", () => {
    const claudeDraft = createInitialAddDraft("claude");
    const nameErrHtml = renderWithI18n(
      <AddProviderInstanceDialogBody
        existingInstanceCount={1}
        draft={claudeDraft}
        submitting={false}
        visibleError="provider.displayNameRequired"
        onSelectProvider={() => {}}
        onDraftChange={() => {}}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );
    const nameInput = extractTagByTestId(
      nameErrHtml,
      "add-instance-name-input",
    );
    const nameErrEl = extractTagByTestId(
      nameErrHtml,
      "add-instance-validation-error",
    );
    expect(extractAttr(nameInput, "aria-invalid")).toBe("true");
    expect(extractAttr(nameInput, "aria-describedby")).toBe(
      extractAttr(nameErrEl, "id"),
    );

    const acpDraft = {
      ...createInitialAddDraft("acp"),
      displayName: "My ACP",
    };
    const acpErrHtml = renderWithI18n(
      <AddProviderInstanceDialogBody
        existingInstanceCount={1}
        draft={acpDraft}
        submitting={false}
        visibleError="provider.acpCommandRequired"
        onSelectProvider={() => {}}
        onDraftChange={() => {}}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );
    const acpCmdInput = extractTagByTestId(acpErrHtml, "add-acp-command-input");
    const acpErrEl = extractTagByTestId(
      acpErrHtml,
      "add-instance-validation-error",
    );
    expect(extractAttr(acpCmdInput, "aria-invalid")).toBe("true");
    expect(extractAttr(acpCmdInput, "aria-describedby")).toBe(
      extractAttr(acpErrEl, "id"),
    );
  });

  test("CustomModelInlineEditor associates labels with display name and model ID inputs", () => {
    const html = renderWithI18n(
      <CustomModelInlineEditor
        entry={{
          id: "my-custom-model",
          displayName: "My Custom Model",
          supportsVision: false,
          effortLevels: [],
          defaultEffort: null,
        }}
        allRows={[]}
        saving={false}
        onSave={async () => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('for="model-display-name-my-custom-model"');
    expect(html).toContain('id="model-display-name-my-custom-model"');
    expect(html).toContain('for="model-id-my-custom-model"');
    expect(html).toContain('id="model-id-my-custom-model"');
  });

  test("ExternalMcpFormDialogBody exposes localized accessible names for env and header key/value inputs", async () => {
    await i18n.changeLanguage("en-US");
    const stdioDraft = {
      ...createEmptyExternalMcpDraft(),
      name: "demo",
      command: "npx",
      envRows: [
        {
          rowId: "env-1",
          name: "API_HOST",
          sensitive: false,
          value: "https://example.com",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
        {
          rowId: "env-2",
          name: "API_SECRET",
          sensitive: true,
          value: "token",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
      ],
    };

    const stdioHtml = renderWithI18n(
      <Dialog open>
        <ExternalMcpFormDialogBody
          mode="create"
          initialDraft={stdioDraft}
          onCancel={() => {}}
        />
      </Dialog>,
    );
    expect(stdioHtml).toContain('aria-label="Variable name (API_HOST)"');
    expect(stdioHtml).toContain('aria-label="Variable value (API_HOST)"');
    expect(stdioHtml).toContain('aria-label="Variable name (API_SECRET)"');
    expect(stdioHtml).toContain('aria-label="Variable value (API_SECRET)"');

    const httpDraft = {
      ...createEmptyExternalMcpDraft(),
      name: "remote",
      transportKind: "streamable_http" as const,
      url: "https://example.com/mcp",
      authKind: "custom_headers" as const,
      headerRows: [
        {
          rowId: "hdr-1",
          name: "X-API-Key",
          sensitive: false,
          value: "abc",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
      ],
    };
    const httpHtml = renderWithI18n(
      <Dialog open>
        <ExternalMcpFormDialogBody
          mode="create"
          initialDraft={httpDraft}
          onCancel={() => {}}
        />
      </Dialog>,
    );
    expect(httpHtml).toContain('aria-label="Header name (X-API-Key)"');
    expect(httpHtml).toContain('aria-label="Header value (X-API-Key)"');
  });

  test("PptxElementActionBar exposes localized accessible name independent of placeholder", async () => {
    const element = {
      key: "slide-1-shape-1",
      slideIndex: 0,
      slideNumber: 1,
      slidePart: "ppt/slides/slide1.xml",
      nodeId: "shape-1",
      nodeName: "Title",
      nodeType: "shape" as const,
      text: "Architecture",
      bounds: { x: 10, y: 10, width: 100, height: 40 },
      zIndex: 0,
    };

    await i18n.changeLanguage("en-US");
    const enHtml = renderWithI18n(
      <PptxElementActionBar
        slideNumber={1}
        element={element}
        noteDraft=""
        noteInputRef={createRef<HTMLInputElement>()}
        onNoteChange={() => {}}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    expect(enHtml).toContain('aria-label="Element note"');

    await i18n.changeLanguage("zh-CN");
    const zhHtml = renderWithI18n(
      <PptxElementActionBar
        slideNumber={1}
        element={element}
        noteDraft=""
        noteInputRef={createRef<HTMLInputElement>()}
        onNoteChange={() => {}}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    expect(zhHtml).toContain('aria-label="元素补充说明"');
  });

  test("binds AppInputGroupInput once, honors explicit child id on FormFieldLabel, and guards aria-disabled hover", () => {
    const groupHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Token</FormFieldLabel>
        <AppInputGroup>
          <AppInputGroupInput data-testid="grouped-input" />
        </AppInputGroup>
        <FormFieldDescription data-testid="grouped-desc">
          Paste token
        </FormFieldDescription>
      </FormField>,
    );
    const labelFor = extractAttr(
      /<label[^>]*>/.exec(groupHtml)?.[0] ?? "",
      "for",
    );
    const groupedInput = extractTagByTestId(groupHtml, "grouped-input");
    const groupedDesc = extractTagByTestId(groupHtml, "grouped-desc");
    expect(extractAttr(groupedInput, "id")).toBe(labelFor);
    expect(extractAttr(groupedInput, "aria-describedby")).toBe(
      extractAttr(groupedDesc, "id"),
    );

    const explicitHtml = renderToStaticMarkup(
      <FormField>
        <FormFieldLabel>Custom ID</FormFieldLabel>
        <Input id="caller-explicit-id" data-testid="explicit-input" />
      </FormField>,
    );
    const explicitFor = extractAttr(
      /<label[^>]*>/.exec(explicitHtml)?.[0] ?? "",
      "for",
    );
    expect(explicitFor).toBe("caller-explicit-id");

    for (const variant of [
      "secondary",
      "ghost",
      "destructive-outline",
      "link",
    ] as const) {
      expect(appButtonVariants({ variant })).toContain("aria-disabled:hover:");
    }
  });

  test("GitCreateBranchDialogBody links branch input to description and FormFieldError", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderWithI18n(
      <Dialog open>
        <GitCreateBranchDialogBody
          branchName="feat/conflict"
          mutationPending={false}
          errorKey="git.errorBranchAlreadyExists"
          errorDetail={null}
          onBranchNameChange={() => {}}
          onSubmit={() => {}}
          onCancel={() => {}}
        />
      </Dialog>,
    );

    const inputTag = extractTagByTestId(html, "git-create-branch-input");
    const errTag = extractTagByTestId(html, "git-create-branch-error");
    const descMatch = /<p[^>]*data-slot="field-description"[^>]*>/.exec(html);
    expect(descMatch).not.toBeNull();
    const descId = extractAttr(descMatch?.[0] ?? "", "id");
    const errId = extractAttr(errTag, "id");

    expect(descId).toBeTruthy();
    expect(errId).toBeTruthy();
    expect(extractAttr(inputTag, "aria-invalid")).toBe("true");
    expect(extractAttr(inputTag, "aria-describedby")).toBe(
      `${descId} ${errId}`,
    );
    expect(errTag).not.toContain('role="alert"');
    expect(extractAttr(errTag, "aria-live")).toBe("polite");
    expect(extractAttr(errTag, "aria-atomic")).toBe("true");
  });

  test("OutboundProxyCustomFields scopes URL error strictly to outbound-proxy-url-input", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderWithI18n(
      <FormField
        orientation="vertical"
        data-testid="outbound-proxy-setting-row"
      >
        <FormFieldLabel>Outbound proxy</FormFieldLabel>
        <FormFieldDescription>Global proxy policy</FormFieldDescription>
        <AppSelect
          value="custom"
          onValueChange={() => {}}
          ariaLabel="Outbound proxy"
          testId="outbound-proxy-mode-select"
          options={[{ value: "custom", label: "Custom" }]}
        />
        <OutboundProxyCustomFields
          customUrl="not-a-valid-url"
          noProxy="localhost"
          username="alice"
          password=""
          hasSavedPassword={false}
          clearPassword={false}
          isDirty={true}
          saving={false}
          urlInputId="proxy-url-id"
          error="Enter a valid proxy URL"
          onCustomUrlChange={() => {}}
          onNoProxyChange={() => {}}
          onUsernameChange={() => {}}
          onPasswordChange={() => {}}
          onToggleClearPassword={() => {}}
          onSave={() => {}}
        />
      </FormField>,
    );

    const urlInput = extractTagByTestId(html, "outbound-proxy-url-input");
    const errTag = extractTagByTestId(html, "outbound-proxy-error");
    const errId = extractAttr(errTag, "id");

    expect(errId).toBeTruthy();
    expect(extractAttr(urlInput, "id")).toBe("proxy-url-id");
    expect(html).toContain('for="proxy-url-id"');
    expect(extractAttr(urlInput, "aria-invalid")).toBe("true");
    expect(extractAttr(urlInput, "aria-describedby")).toBe(errId);
    expect(extractAttr(errTag, "aria-live")).toBe("polite");
    expect(extractAttr(errTag, "aria-atomic")).toBe("true");

    for (const siblingTestId of [
      "outbound-proxy-mode-select",
      "outbound-proxy-noproxy-input",
      "outbound-proxy-username-input",
      "outbound-proxy-password-input",
    ]) {
      const siblingTag = extractTagByTestId(html, siblingTestId);
      expect(extractAttr(siblingTag, "aria-invalid")).not.toBe("true");
      expect(extractAttr(siblingTag, "aria-describedby") ?? "").not.toContain(
        errId ?? "",
      );
    }
  });

  test("PermissionRuleAddCard and PermissionRuleRow render visible labels and wire FormFieldError", async () => {
    await i18n.changeLanguage("en-US");
    const addHtml = renderWithI18n(
      <PermissionRuleAddCard
        scopes={[{ key: "/repo/pamu", label: "Pamu", ruleCount: 0 }]}
        effectiveAddScope="/repo/pamu"
        addEffect="allow"
        addPattern="git status"
        addValidationError="Pattern cannot be empty"
        canAddRule={true}
        busy={false}
        onAddScopeChange={() => {}}
        onAddEffectChange={() => {}}
        onAddPatternChange={() => {}}
        onAddRule={() => {}}
      />,
    );

    const addLabelMatch = /<label[^>]*>Command prefix<\/label>/.exec(addHtml);
    expect(addLabelMatch).not.toBeNull();
    expect(addLabelMatch?.[0]).not.toContain("sr-only");
    const addLabelFor = extractAttr(addLabelMatch?.[0] ?? "", "for");

    const addInput = extractTagByTestId(
      addHtml,
      "permission-rule-pattern-input",
    );
    const addErr = extractTagByTestId(addHtml, "permission-rule-pattern-error");
    const addErrId = extractAttr(addErr, "id");
    const workspaceSelect = extractTagByTestId(
      addHtml,
      "permission-rule-workspace-select",
    );

    expect(addLabelFor).toBeTruthy();
    expect(extractAttr(addInput, "id")).toBe(addLabelFor);
    expect(extractAttr(addInput, "value")).toBe("git status");
    expect(extractAttr(addInput, "aria-invalid")).toBe("true");
    expect(extractAttr(addInput, "aria-describedby")).toBe(addErrId);
    expect(extractAttr(addErr, "aria-live")).toBe("polite");
    expect(extractAttr(addErr, "aria-atomic")).toBe("true");
    expect(extractAttr(workspaceSelect, "aria-invalid")).not.toBe("true");

    const editRowHtml = renderWithI18n(
      <PermissionRuleRow
        entry={{
          scopeKey: "/repo/pamu",
          scopeLabel: "Pamu",
          rule: {
            id: "rule-1",
            effect: "deny",
            pattern: "rm -rf",
            createdAt: 1,
          },
        }}
        showScopeBadge={false}
        editing={true}
        onEditingChange={() => {}}
        busy={false}
        onUpdate={async () => true}
        onDelete={async () => {}}
      />,
    );

    const editLabelMatch = /<label[^>]*>Command prefix<\/label>/.exec(
      editRowHtml,
    );
    expect(editLabelMatch).not.toBeNull();
    expect(editLabelMatch?.[0]).not.toContain("sr-only");
    const editLabelFor = extractAttr(editLabelMatch?.[0] ?? "", "for");
    expect(editLabelFor).toBeTruthy();
    const editInputMatch =
      /<input[^>]*data-slot="input-group-control"[^>]*>/.exec(editRowHtml);
    expect(editInputMatch).not.toBeNull();
    expect(extractAttr(editInputMatch?.[0] ?? "", "id")).toBe(editLabelFor);
    expect(extractAttr(editInputMatch?.[0] ?? "", "value")).toBe("rm -rf");
  });
});
