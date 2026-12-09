/**
 * Static-markup UI tests for `UnsavedChangesDialogBody` covering close-tab,
 * switch-workspace, and remove-workspace confirmation dialogs in zh-CN and en-US.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { UnsavedChangesDialogBody } from "@/features/workspace-pane/unsaved-guard/UnsavedChangesDialog";
import i18n from "@/i18n";

// Renders a React element under I18nextProvider and Dialog root in the target locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(Dialog, { open: true }, node),
    ),
  );
}

describe("UnsavedChangesDialogBody", () => {
  const noop = () => {};

  test("renders close-tab 3-choice dialog in zh-CN and en-US", async () => {
    const prompt = {
      kind: "close_tab" as const,
      workspaceId: "ws-1",
      worktreePath: null,
      rootKey: "ws-1::",
      executionRootKey: "",
      file: {
        workspaceId: "ws-1",
        workspaceName: "Pamu",
        relativePath: "src/app.ts",
        hasConflict: false,
        missingOnDisk: false,
      },
      onProceed: noop,
    };

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(UnsavedChangesDialogBody, {
        prompt,
        saving: false,
        onSaveAndContinue: noop,
        onDiscardAndContinue: noop,
        onCancel: noop,
      }),
    );
    expect(zhHtml).toContain("app.ts");
    expect(zhHtml).toContain("src/app.ts");
    expect(zhHtml).toContain("保存并关闭");
    expect(zhHtml).toContain("放弃修改并关闭");
    expect(zhHtml).toContain("取消");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(UnsavedChangesDialogBody, {
        prompt,
        saving: false,
        onSaveAndContinue: noop,
        onDiscardAndContinue: noop,
        onCancel: noop,
      }),
    );
    expect(enHtml).toContain("Save &amp; close");
    expect(enHtml).toContain("Discard &amp; close");
    expect(enHtml).toContain("Cancel");
  });

  test("renders switch-workspace and remove-workspace file lists with conflict/missing badges", async () => {
    const switchHtml = await renderInLocale(
      "zh-CN",
      createElement(UnsavedChangesDialogBody, {
        prompt: {
          kind: "switch_workspace",
          workspaceId: "ws-1",
          files: [
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "src/a.ts",
              hasConflict: true,
              missingOnDisk: false,
            },
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "src/b.ts",
              hasConflict: false,
              missingOnDisk: true,
            },
          ],
          onProceed: noop,
        },
        saving: false,
        onSaveAndContinue: noop,
        onDiscardAndContinue: noop,
        onCancel: noop,
      }),
    );
    expect(switchHtml).toContain("src/a.ts");
    expect(switchHtml).toContain("src/b.ts");
    expect(switchHtml).toContain("存在冲突");
    expect(switchHtml).toContain("路径已变化");
    expect(switchHtml).toContain("全部保存并继续");
    expect(switchHtml).toContain("放弃未保存修改并继续");

    const removeHtml = await renderInLocale(
      "en-US",
      createElement(UnsavedChangesDialogBody, {
        prompt: {
          kind: "remove_workspace",
          workspaceId: "ws-1",
          files: [
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "README.md",
              hasConflict: false,
              missingOnDisk: false,
            },
          ],
          onProceed: noop,
        },
        saving: false,
        onSaveAndContinue: noop,
        onDiscardAndContinue: noop,
        onCancel: noop,
      }),
    );
    expect(removeHtml).toContain("README.md");
    expect(removeHtml).toContain("Save all &amp; continue");
    expect(removeHtml).toContain("Discard &amp; continue");
  });
});
