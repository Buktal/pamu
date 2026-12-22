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
import {
  ClosableTabItem,
  ClosableTabs,
  StaticTabItem,
} from "@/components/ClosableTabs";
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
import {
  DEFAULT_LUCIDE_STROKE_WIDTH,
  PanelLeftCollapsedIcon,
  PanelLeftExpandedIcon,
  PanelRightCollapsedIcon,
  PanelRightExpandedIcon,
  WindowMaximizeIcon,
  WindowRestoreIcon,
} from "@/components/icons";
import {
  Collapsible,
  RollingTriggerLabel,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  AppAlertDialogContent,
  AppDialogContent,
  AppHoverCardContent,
  AppTooltipContent,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Dialog } from "@/components/ui/dialog";
import { HoverCard } from "@/components/ui/hover-card";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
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
    expect(primary).toContain("text-base");
    expect(primary).toContain("h-7");
    expect(primary).toContain("bg-primary");
    expect(primary).toContain("transition-colors");
    expect(primary).not.toContain("translate-y-px");

    const destructiveOutline = renderToStaticMarkup(
      createElement(
        Button,
        { type: "button", variant: "destructive-outline", size: "sm" },
        "Discard",
      ),
    );
    expect(destructiveOutline).toContain("text-sm");
    expect(destructiveOutline).toContain("h-6");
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

  test("BrandBadge uses canonical pamu.svg emblem and BrandWatermark shares its folded-ribbon P paths", () => {
    const badgeHtml = renderToStaticMarkup(createElement(BrandBadge));
    expect(badgeHtml).toContain("pamu-brand-badge");
    expect(badgeHtml).toContain('src="/pamu.svg"');

    const watermarkHtml = renderToStaticMarkup(createElement(BrandWatermark));
    expect(watermarkHtml).toContain("pamu-brand-watermark");
    expect(watermarkHtml).toContain("180.16260241553778,512.2210235640648");
    expect(watermarkHtml).toContain("293.32396777831747,363.0171451778496");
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

    // Opening AppDialogContent / AppAlertDialogContent mounts strictly one OverlayModalScope child.
    const dialogEl = AppDialogContent({ children: "Body" });
    const dialogChildren = Array.isArray(dialogEl.props.children)
      ? dialogEl.props.children
      : [dialogEl.props.children];
    const overlayScopeCountInDialog = dialogChildren.filter(
      (child: unknown) =>
        child &&
        typeof child === "object" &&
        "type" in child &&
        typeof child.type === "function" &&
        child.type.name === "OverlayModalScope",
    ).length;
    expect(overlayScopeCountInDialog).toBe(1);

    const alertEl = AppAlertDialogContent({ children: "Alert Body" });
    const alertChildren = Array.isArray(alertEl.props.children)
      ? alertEl.props.children
      : [alertEl.props.children];
    const overlayScopeCountInAlert = alertChildren.filter(
      (child: unknown) =>
        child &&
        typeof child === "object" &&
        "type" in child &&
        typeof child.type === "function" &&
        child.type.name === "OverlayModalScope",
    ).length;
    expect(overlayScopeCountInAlert).toBe(1);
  });

  test("shell icons, SmoothCollapsible, RollingTriggerLabel, ToggleSwitch sizing, and arrowless overlays render cleanly", () => {
    expect(DEFAULT_LUCIDE_STROKE_WIDTH).toBe(1.5);
    const iconsHtml = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(WindowMaximizeIcon),
        createElement(WindowRestoreIcon),
        createElement(PanelLeftExpandedIcon),
        createElement(PanelLeftCollapsedIcon),
        createElement(PanelRightExpandedIcon),
        createElement(PanelRightCollapsedIcon),
      ),
    );
    expect(iconsHtml).toContain("<svg");
    expect(iconsHtml).toContain("M7 21H17");

    const collapsibleHtml = renderToStaticMarkup(
      createElement(
        Collapsible,
        { defaultOpen: true },
        createElement(
          SmoothCollapsibleContent,
          null,
          createElement("span", null, "Smooth Body"),
        ),
      ),
    );
    expect(collapsibleHtml).toContain("pamu-collapsible-panel");
    expect(collapsibleHtml).toContain("pamu-collapsible-inner");
    expect(collapsibleHtml).toContain("Smooth Body");

    const rollingHtml = renderToStaticMarkup(
      createElement(RollingTriggerLabel, {
        labelKey: "model-1",
        label: "Claude Sonnet",
      }),
    );
    expect(rollingHtml).toContain("Claude Sonnet");

    const compactToggleHtml = renderToStaticMarkup(
      createElement(ToggleSwitch, {
        checked: false,
        size: "sm",
        onCheckedChange: () => {},
        ariaLabel: "Compact switch",
      }),
    );
    expect(compactToggleHtml).toContain("w-7");
    expect(compactToggleHtml).toContain("h-4");
    expect(compactToggleHtml).toContain("data-unchecked:bg-primary/30");
    expect(compactToggleHtml).not.toContain(
      "dark:data-unchecked:bg-foreground",
    );

    const closeBtnHtml = renderToStaticMarkup(
      createElement(
        Button,
        {
          variant: "ghost",
          className: "hover:bg-destructive hover:text-destructive-foreground",
        },
        "Close",
      ),
    );
    expect(closeBtnHtml).toContain("hover:bg-destructive");
    expect(closeBtnHtml).not.toContain("dark:hover:bg-");

    const destructiveBtnHtml = renderToStaticMarkup(
      createElement(Button, { variant: "destructive" }, "Delete"),
    );
    expect(destructiveBtnHtml).toContain("focus-visible:ring-ring");
    expect(destructiveBtnHtml).not.toContain(
      "dark:focus-visible:ring-destructive",
    );

    const staticTabHtml = renderToStaticMarkup(
      createElement(
        ClosableTabs,
        {
          value: "files",
          onValueChange: () => {},
          ariaLabel: "Workspace pane",
        },
        createElement(
          StaticTabItem,
          { value: "files", selected: true, tabTestId: "static-tab-files" },
          "Files",
        ),
      ),
    );
    expect(staticTabHtml).toContain("bg-selected");
    expect(staticTabHtml).not.toContain(
      "group-data-[variant=line]/tabs-list:data-active:bg-transparent",
    );

    const searchGroupHtml = renderToStaticMarkup(
      createElement(AppInputGroup, { className: "bg-transparent" }, "Search"),
    );
    expect(searchGroupHtml).toContain("bg-transparent");
    expect(searchGroupHtml).not.toContain("dark:bg-input/30");

    const tooltipHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        { delay: 0 },
        createElement(
          Tooltip,
          { open: false },
          createElement(AppTooltipContent, null, "Hint"),
        ),
      ),
    );
    expect(tooltipHtml).toBe("");

    const hoverCardHtml = renderToStaticMarkup(
      createElement(
        HoverCard,
        { open: false },
        createElement(AppHoverCardContent, null, "Preview"),
      ),
    );
    expect(hoverCardHtml).toBe("");
  });
});
