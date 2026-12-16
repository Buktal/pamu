/**
 * Static-markup unit tests for Pamu's `components/` DESIGN.md composition layer.
 * Verifies accessible roles, semantic tokens, and prop wiring across Button, ConfirmDialogBody,
 * StatusAlert, EmptyState, SegmentedControl, StatusBadge, FormField, and ToggleSwitch.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandBadge, BrandWatermark } from "@/components/BrandMark";
import { Button, Pressable } from "@/components/Button";
import { ClosableTabItem, ClosableTabs } from "@/components/ClosableTabs";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/EmptyState";
import {
  AppInputGroup,
  AppInputGroupInput,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldGroup,
  FormFieldLabel,
  InputGroupAddon,
  ShortcutKbd,
} from "@/components/FormField";
import { AppAlertDialogContent, AppDialogContent } from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Dialog } from "@/components/ui/dialog";
import { isBlockingModalOpen } from "@/state";

function PortalChildProbe({ onRender }: { onRender: () => void }) {
  onRender();
  return createElement("span", null, "Modal Body");
}

describe("components/ composition layer", () => {
  test("Button applies DESIGN.md typography and destructive variants", () => {
    const primary = renderToStaticMarkup(
      createElement(Button, { type: "button" }, "Save"),
    );
    expect(primary).toContain("text-sm");
    expect(primary).toContain("bg-primary");

    const destructiveOutline = renderToStaticMarkup(
      createElement(
        Button,
        { type: "button", variant: "destructive-outline", size: "sm" },
        "Discard",
      ),
    );
    expect(destructiveOutline).toContain("text-sm");
    expect(destructiveOutline).toContain("bg-destructive-surface");
  });

  test("Pressable preserves Base UI button semantics, callback className, and non-blocking disabled tooltips", () => {
    const nativeHtml = renderToStaticMarkup(
      createElement(
        Pressable,
        {
          disabled: true,
          title: "Blocked while turn is running",
          className: (state) => (state.disabled ? "cursor-not-allowed" : ""),
        },
        "Row",
      ),
    );
    expect(nativeHtml).toContain('data-slot="pressable"');
    expect(nativeHtml).toContain('type="button"');
    expect(nativeHtml).toContain('title="Blocked while turn is running"');
    expect(nativeHtml).toContain("cursor-not-allowed");
    expect(nativeHtml).toContain("focus-visible:ring-2");
    expect(nativeHtml).not.toContain("disabled:pointer-events-none");
    expect(nativeHtml).not.toContain("disabled:opacity-50");

    const anchorHtml = renderToStaticMarkup(
      createElement(
        Pressable,
        {
          nativeButton: false,
          render: createElement("a", { href: "#details" }),
        },
        "Details",
      ),
    );
    expect(anchorHtml).toContain("<a ");
    expect(anchorHtml).toContain('role="button"');
    expect(anchorHtml).not.toContain('type="button"');
  });

  test("StatusAlert maps destructive/warning to role=alert and info/neutral to role=status", () => {
    const errHtml = renderToStaticMarkup(
      createElement(StatusAlert, {
        tone: "destructive",
        title: "Save failed",
        description: "Permission denied",
        action: createElement(Button, { size: "xs" }, "Retry"),
      }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain("bg-destructive-surface");
    expect(errHtml).toContain("Retry");

    const infoHtml = renderToStaticMarkup(
      createElement(StatusAlert, {
        tone: "info",
        description: "Synced",
      }),
    );
    expect(infoHtml).toContain('role="status"');
    expect(infoHtml).toContain("bg-info-surface");
  });

  test("ConfirmDialogBody, EmptyState, SegmentedControl, StatusBadge, FormField, and ToggleSwitch render cleanly", () => {
    const confirmHtml = renderToStaticMarkup(
      createElement(
        ConfirmDialogBody,
        {
          tone: "warning",
          title: "Unsaved changes",
          description: "Save before continuing?",
          footer: createElement(Button, { type: "button" }, "Save"),
        },
        createElement("div", null, "file.ts"),
      ),
    );
    expect(confirmHtml).toContain("Unsaved changes");
    expect(confirmHtml).toContain("file.ts");

    const emptyHtml = renderToStaticMarkup(
      createElement(EmptyState, {
        title: "No files",
        description: "Open a directory to browse files.",
        compact: true,
      }),
    );
    expect(emptyHtml).toContain("No files");
    expect(emptyHtml).toContain('data-slot="empty"');

    const segmentedHtml = renderToStaticMarkup(
      createElement(SegmentedControl, {
        value: "files",
        onValueChange: () => {},
        ariaLabel: "Side pane mode",
        options: [
          { value: "files", label: "Files", testId: "seg-files" },
          { value: "git", label: "Git", testId: "seg-git" },
        ],
      }),
    );
    expect(segmentedHtml).toContain('data-testid="seg-files"');
    expect(segmentedHtml).toContain("data-pressed");

    const badgeHtml = renderToStaticMarkup(
      createElement(StatusBadge, { tone: "success", shape: "pill" }, "Ready"),
    );
    expect(badgeHtml).toContain("bg-success-surface");
    expect(badgeHtml).toContain("Ready");

    const fieldHtml = renderToStaticMarkup(
      createElement(
        FormFieldGroup,
        null,
        createElement(
          FormField,
          null,
          createElement(FormFieldLabel, { htmlFor: "search" }, "Search"),
          createElement(
            AppInputGroup,
            null,
            createElement(InputGroupAddon, { align: "inline-start" }, "Q"),
            createElement(AppInputGroupInput, {
              id: "search",
              placeholder: "Filter...",
            }),
          ),
          createElement(FormFieldDescription, null, "Type to filter"),
          createElement(FormFieldError, null, "Required"),
        ),
        createElement(ShortcutKbd, null, "Esc"),
      ),
    );
    expect(fieldHtml).toContain('data-slot="field-group"');
    expect(fieldHtml).toContain('data-slot="input-group"');
    expect(fieldHtml).toContain('data-slot="kbd"');

    const toggleHtml = renderToStaticMarkup(
      createElement(ToggleSwitch, {
        checked: true,
        onCheckedChange: () => {},
        ariaLabel: "Auto-check updates",
        testId: "toggle-auto",
      }),
    );
    expect(toggleHtml).toContain('role="switch"');
    expect(toggleHtml).toContain('aria-checked="true"');
    expect(toggleHtml).toContain('data-testid="toggle-auto"');

    const tabsHtml = renderToStaticMarkup(
      createElement(
        ClosableTabs,
        {
          value: "tab-1",
          onValueChange: () => {},
          ariaLabel: "Open tabs",
        },
        createElement(
          ClosableTabItem,
          {
            value: "tab-1",
            selected: true,
            tabTestId: "closable-tab-1",
            closeTestId: "closable-tab-close-1",
            closeAriaLabel: "Close tab 1",
            onClose: () => {},
          },
          "main.ts",
        ),
      ),
    );
    expect(tabsHtml).toContain('role="tablist"');
    expect(tabsHtml).toContain('data-testid="closable-tab-1"');
    expect(tabsHtml).toContain('data-testid="closable-tab-close-1"');
  });

  test("BrandBadge renders P emblem and BrandWatermark renders geometric P paths", () => {
    const badgeHtml = renderToStaticMarkup(createElement(BrandBadge));
    expect(badgeHtml).toContain(">P<");
    expect(badgeHtml).not.toContain(">D<");

    const watermarkHtml = renderToStaticMarkup(createElement(BrandWatermark));
    expect(watermarkHtml).toContain("M44 28H98");
    expect(watermarkHtml).toContain("M72 52H96");
  });

  test("closed Dialog, AlertDialog, and ConfirmDialog keep overlay portals and modal scopes unmounted", () => {
    let portalChildEvaluated = 0;
    const recordRender = () => {
      portalChildEvaluated += 1;
    };

    const closedDialogHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: false, onOpenChange: () => {} },
        createElement(
          AppDialogContent,
          null,
          createElement(PortalChildProbe, { onRender: recordRender }),
        ),
      ),
    );
    expect(closedDialogHtml).toBe("");
    expect(portalChildEvaluated).toBe(0);

    const closedAlertHtml = renderToStaticMarkup(
      createElement(
        AlertDialog,
        { open: false, onOpenChange: () => {} },
        createElement(
          AppAlertDialogContent,
          null,
          createElement(PortalChildProbe, { onRender: recordRender }),
        ),
      ),
    );
    expect(closedAlertHtml).toBe("");
    expect(portalChildEvaluated).toBe(0);

    const closedConfirmHtml = renderToStaticMarkup(
      createElement(ConfirmDialog, {
        open: false,
        onOpenChange: () => {},
        title: "Closed Confirm",
        description: "Hidden",
      }),
    );
    expect(closedConfirmHtml).toBe("");
    expect(isBlockingModalOpen()).toBe(false);
  });
});
