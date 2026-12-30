/**
 * Accessibility unit tests for `FormField` React context ARIA wiring, `useFormFieldA11y`,
 * `Input`, `AppTextarea`, all six `FormFieldError` consumers, and previously placeholder-only
 * inputs in `ExternalMcpFormDialog`, `ProviderModelsQuickAdd`, and `PptxElementActionBar`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { PptxElementActionBar } from "@/components/document-preview/PptxElementActionBar";
import {
  AppTextarea,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
  useFormFieldA11y,
} from "@/components/FormField";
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
    // Omit role="alert" on FormFieldError when already linked via aria-describedby inside FormField.
    expect(errTag).not.toContain('role="alert"');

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
    expect(stdioHtml).toContain('aria-label="Variable name"');
    expect(stdioHtml).toContain('aria-label="Variable value"');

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
    expect(httpHtml).toContain('aria-label="Header name"');
    expect(httpHtml).toContain('aria-label="Header value"');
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
});
