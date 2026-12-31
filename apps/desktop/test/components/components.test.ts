/**
 * Static-markup unit tests for Pamu's `components/` DESIGN.md composition layer.
 * Verifies accessible roles, semantic tokens, and prop wiring across Button, ConfirmDialogBody,
 * StatusAlert, EmptyState, SegmentedControl, StatusBadge, FormField, and ToggleSwitch.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { Button, Pressable } from "@/components/Button";
import {
  ClosableTabItem,
  ClosableTabs,
  hasHorizontalTextOverflow,
  StaticTabItem,
} from "@/components/ClosableTabs";
import {
  ConfirmDialog,
  ConfirmDialogBody,
  resolveConfirmDialogDefaultFocus,
} from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/EmptyState";
import {
  AppCheckbox,
  AppInputGroup,
  AppInputGroupInput,
  AppTextarea,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldGroup,
  FormFieldLabel,
  InputGroupAddon,
  InputGroupButton,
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
  CollapsibleTrigger,
  RollingTriggerLabel,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  AppAlertDialogContent,
  AppContextMenuContent,
  AppContextMenuItem,
  AppContextMenuSubContent,
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDropdownMenuSubContent,
  AppHoverCardContent,
  AppTooltipContent,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SettingsDashedEmptyState,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import {
  BrandBadge,
  ShellSidebarFooter,
  ShellSidebarHeader,
  WindowControls,
} from "@/components/shell-chrome";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Dialog } from "@/components/ui/dialog";
import { HoverCard } from "@/components/ui/hover-card";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { stripWindowsVerbatimPrefix } from "@/lib/executionRoot";
import {
  INITIAL_HOST_INFO,
  isBlockingModalOpen,
  useLayoutStore,
  useSettingsStore,
} from "@/state";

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
    expect(primary).toContain("cursor-pointer");
    expect(primary).toContain("disabled:cursor-default");
    expect(primary).toContain("min-h-7");
    expect(primary).toContain("bg-primary");
    expect(primary).toContain("disabled:bg-surface-hover");
    expect(primary).toContain("disabled:text-subtle-foreground");
    expect(primary).toContain("disabled:opacity-100");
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
    expect(destructiveOutline).toContain("min-h-6");
    expect(destructiveOutline).toContain("bg-transparent");
    expect(destructiveOutline).toContain("hover:bg-destructive-surface");
    expect(destructiveOutline).toContain("hover:border-destructive/60");
    expect(destructiveOutline).toContain("border-destructive/40");

    // Outline and secondary stay calm translucent neutrals so dark theme never shows bright fills.
    const outline = renderToStaticMarkup(
      createElement(Button, { type: "button", variant: "outline" }, "Add"),
    );
    expect(outline).toContain("bg-transparent");
    expect(outline).toContain("border-border");
    expect(outline).toContain("hover:border-border-hover");
    expect(outline).toContain("hover:bg-hover");
    expect(outline).not.toContain("bg-primary");

    const secondary = renderToStaticMarkup(
      createElement(Button, { type: "button", variant: "secondary" }, "Retry"),
    );
    expect(secondary).toContain("bg-secondary");
    expect(secondary).toContain("hover:bg-secondary-hover");

    const link = renderToStaticMarkup(
      createElement(Button, { type: "button", variant: "link" }, "Docs"),
    );
    expect(link).toContain("text-primary-surface-foreground");

    const destructiveSolid = renderToStaticMarkup(
      createElement(
        Button,
        { type: "button", variant: "destructive" },
        "Delete",
      ),
    );
    expect(destructiveSolid).toContain("bg-destructive-solid");
    expect(destructiveSolid).toContain("text-destructive-solid-foreground");
    expect(destructiveSolid).toContain("hover:bg-destructive-solid-hover");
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
    expect(nativeHtml).toContain("disabled:cursor-default");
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
    expect(anchorHtml).toContain("cursor-pointer");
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
    expect(errHtml).toContain("border-destructive/30");
    expect(errHtml).toContain("Retry");

    const errWithIconHtml = renderToStaticMarkup(
      createElement(StatusAlert, {
        tone: "destructive",
        icon: createElement("span", null, "!"),
        description: "Permission denied",
      }),
    );
    expect(errWithIconHtml).toContain("text-destructive-surface-foreground");

    const checkboxHtml = renderToStaticMarkup(
      createElement(AppCheckbox, { "aria-label": "Accept" }),
    );
    expect(checkboxHtml).toContain("border-control-border");
    expect(checkboxHtml).not.toContain("dark:bg-input/30");

    const textareaHtml = renderToStaticMarkup(
      createElement(AppTextarea, { placeholder: "Notes" }),
    );
    expect(textareaHtml).toContain("border-input-border");
    expect(textareaHtml).not.toContain("dark:bg-input/30");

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

    const recessedSegmentedHtml = renderToStaticMarkup(
      createElement(SegmentedControl, {
        value: "daily",
        onValueChange: () => {},
        ariaLabel: "Heatmap mode",
        variant: "recessed",
        options: [
          { value: "daily", label: "Daily", testId: "recessed-daily" },
          { value: "weekly", label: "Weekly", testId: "recessed-weekly" },
        ],
      }),
    );
    expect(recessedSegmentedHtml).toContain('data-spacing="0"');
    expect(recessedSegmentedHtml).toContain("data-pressed:bg-card");
    expect(recessedSegmentedHtml).not.toContain("shadow-xs");

    const badgeHtml = renderToStaticMarkup(
      createElement(StatusBadge, { tone: "success" }, "Ready"),
    );
    expect(badgeHtml).toContain("bg-success-surface");
    expect(badgeHtml).toContain("border-0");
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
    expect(fieldHtml).toContain("text-destructive-surface-foreground");
    expect(fieldHtml).toContain("pamu-kbd");
    expect(fieldHtml).toContain(
      "in-data-[slot=tooltip-content]:text-muted-foreground",
    );

    const inputGroupBtnHtml = renderToStaticMarkup(
      createElement(InputGroupButton, { size: "icon-xs" }, "×"),
    );
    expect(inputGroupBtnHtml).toContain('data-slot="button"');
    expect(inputGroupBtnHtml).toContain("rounded-md");
    expect(inputGroupBtnHtml).not.toContain("var(--radius)");

    const decorativeSpinnerHtml = renderToStaticMarkup(
      createElement(AppSpinner),
    );
    expect(decorativeSpinnerHtml).toContain('aria-hidden="true"');
    expect(decorativeSpinnerHtml).not.toContain('role="status"');
    expect(decorativeSpinnerHtml).not.toContain("aria-label=");

    const labeledSpinnerHtml = renderToStaticMarkup(
      createElement(AppSpinner, { "aria-label": "Saving" }),
    );
    expect(labeledSpinnerHtml).toContain('role="status"');
    expect(labeledSpinnerHtml).toContain('aria-label="Saving"');
    expect(labeledSpinnerHtml).not.toContain("aria-hidden=");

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
        createElement(
          ClosableTabItem,
          {
            value: "tab-2",
            selected: false,
            tabTestId: "closable-tab-2",
            closeTestId: "closable-tab-close-2",
            closeAriaLabel: "Close tab 2",
            onClose: () => {},
            trailing: createElement("span", {
              "data-testid": "tab-trailing-error",
            }),
          },
          "README.md",
        ),
      ),
    );
    expect(tabsHtml).toContain('role="tablist"');
    expect(tabsHtml).toContain('data-testid="closable-tab-1"');
    expect(tabsHtml).toContain('data-testid="closable-tab-close-1"');
    expect(tabsHtml).toContain('data-testid="closable-tab-2"');
    expect(tabsHtml).toContain("min-w-0 flex-1");
    expect(tabsHtml).toContain(
      '<span data-overflow="false" class="pamu-tab-overflow-mask min-w-0 truncate">README.md</span><span data-testid="tab-trailing-error"></span>',
    );
    expect(tabsHtml).not.toContain("pamu-tab-fade-mask");
    expect(tabsHtml).not.toContain("pamu-tab-fade-mask-hover");

    expect(hasHorizontalTextOverflow(null)).toBe(false);
    expect(
      hasHorizontalTextOverflow({ scrollWidth: 80, clientWidth: 80 }),
    ).toBe(false);
    expect(
      hasHorizontalTextOverflow({ scrollWidth: 81, clientWidth: 80 }),
    ).toBe(false);
    expect(
      hasHorizontalTextOverflow({ scrollWidth: 100, clientWidth: 80 }),
    ).toBe(true);

    expect(
      renderToStaticMarkup(createElement(Button, { variant: "outline" }, "No")),
    ).toContain('data-variant="outline"');
    expect(
      renderToStaticMarkup(
        createElement(Button, { variant: "destructive" }, "Yes"),
      ),
    ).toContain('data-variant="destructive"');
    expect(renderToStaticMarkup(createElement(Button, null, "Ok"))).toContain(
      'data-variant="default"',
    );
  });

  test("resolveConfirmDialogDefaultFocus picks safe dismiss variants and ignores primary or destructive buttons", () => {
    const makeBtn = (opts: { variant?: string; defaultFocus?: boolean }) => ({
      getAttribute: (name: string) => {
        if (name === "data-variant") return opts.variant ?? null;
        if (name === "data-default-focus")
          return opts.defaultFocus ? "true" : null;
        return null;
      },
    });
    const makeFooter = (buttons: unknown[]) =>
      ({
        querySelectorAll: () => buttons,
      }) as unknown as HTMLElement;

    expect(resolveConfirmDialogDefaultFocus(null)).toBeNull();
    expect(resolveConfirmDialogDefaultFocus(makeFooter([]))).toBeNull();

    const defaultBtn = makeBtn({ variant: "default" });
    const destructiveBtn = makeBtn({ variant: "destructive" });
    const destructiveOutlineBtn = makeBtn({ variant: "destructive-outline" });
    const outlineCancelBtn = makeBtn({ variant: "outline" });
    const secondaryCancelBtn = makeBtn({ variant: "secondary" });
    const ghostCancelBtn = makeBtn({ variant: "ghost" });

    expect(
      resolveConfirmDialogDefaultFocus(
        makeFooter([destructiveBtn, defaultBtn, outlineCancelBtn]),
      ),
    ).toBe(outlineCancelBtn as unknown as HTMLElement);
    expect(
      resolveConfirmDialogDefaultFocus(
        makeFooter([destructiveOutlineBtn, secondaryCancelBtn]),
      ),
    ).toBe(secondaryCancelBtn as unknown as HTMLElement);
    expect(
      resolveConfirmDialogDefaultFocus(
        makeFooter([defaultBtn, ghostCancelBtn]),
      ),
    ).toBe(ghostCancelBtn as unknown as HTMLElement);

    const explicitBtn = makeBtn({ variant: "default", defaultFocus: true });
    expect(
      resolveConfirmDialogDefaultFocus(
        makeFooter([outlineCancelBtn, destructiveBtn, explicitBtn]),
      ),
    ).toBe(explicitBtn as unknown as HTMLElement);

    expect(
      resolveConfirmDialogDefaultFocus(
        makeFooter([defaultBtn, destructiveBtn, destructiveOutlineBtn]),
      ),
    ).toBeNull();
  });

  test("BrandBadge renders canonical pamu.svg emblem cleanly", () => {
    const svgSource = readFileSync(
      resolve(import.meta.dir, "../../public/pamu.svg"),
      "utf8",
    );
    expect(svgSource).toContain('clipPath id="pane-back-clip"');
    expect(svgSource).toContain("scale(1.6138)");
    expect(svgSource).toContain('fill="#1e40af"');

    const colorHtml = renderToStaticMarkup(createElement(BrandBadge));
    expect(colorHtml).toContain("pamu-brand-badge");
    expect(colorHtml).toContain('data-brand-variant="color"');
    expect(colorHtml).toContain('src="/pamu.svg"');

    const monoHtml = renderToStaticMarkup(
      createElement(BrandBadge, { variant: "monochrome" }),
    );
    expect(monoHtml).toContain('data-brand-variant="monochrome"');
    expect(monoHtml).toContain("text-foreground");
    expect(monoHtml).toContain("scale(1.6138)");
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

    // Opening AppDialogContent / AppAlertDialogContent mounts strictly one OverlayModalScope child and omits backdrop blur.
    const dialogEl = AppDialogContent({ children: "Body" });
    const portalChildren = Array.isArray(dialogEl.props.children)
      ? dialogEl.props.children
      : [dialogEl.props.children];
    const backdropEl = portalChildren[0] as { props?: { className?: string } };
    expect(backdropEl?.props?.className ?? "").not.toContain(
      "backdrop-blur-xs",
    );
    const popupEl = portalChildren[1] as { props?: { children?: unknown } };
    const dialogChildren = Array.isArray(popupEl?.props?.children)
      ? popupEl.props.children
      : [popupEl?.props?.children];
    const overlayScopeCountInDialog = dialogChildren.filter(
      (child: unknown) =>
        child &&
        typeof child === "object" &&
        "type" in child &&
        typeof child.type === "function" &&
        child.type.name === "OverlayModalScope",
    ).length;
    expect(overlayScopeCountInDialog).toBe(1);

    const dialogSlotsHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: false },
        createElement(
          AppDialogContent,
          null,
          createElement(
            AppDialogHeader,
            null,
            createElement(AppDialogDescription, null, "Details"),
          ),
          createElement(AppDialogBody, null, "Scrollable"),
          createElement(AppDialogFooter, null, "Flush"),
          createElement(AppDialogFooter, { flush: false }, "NonFlush"),
        ),
      ),
    );
    expect(dialogSlotsHtml).toBe("");
    const headerHtml = renderToStaticMarkup(
      createElement(AppDialogHeader, null, "Header"),
    );
    expect(headerHtml).toContain("pr-8");
    const bodyHtml = renderToStaticMarkup(
      createElement(AppDialogBody, null, "Body"),
    );
    expect(bodyHtml).toContain("overflow-y-auto");
    const flushFooterHtml = renderToStaticMarkup(
      createElement(AppDialogFooter, null, "Save"),
    );
    expect(flushFooterHtml).toContain("-mx-5 -mb-5");
    expect(flushFooterHtml).toContain("border-t border-border-subtle");
    const nonFlushFooterHtml = renderToStaticMarkup(
      createElement(AppDialogFooter, { flush: false }, "Save"),
    );
    expect(nonFlushFooterHtml).toContain("mx-0 mb-0");
    expect(nonFlushFooterHtml).not.toContain("-mx-5");
    expect(
      AppDropdownMenuSubContent({ children: "Sub" }).props.className,
    ).toContain("bg-menu");
    expect(
      AppContextMenuSubContent({ children: "Sub" }).props.className,
    ).toContain("w-max min-w-44 max-w-80");
    expect(
      AppContextMenuContent({ children: "Ctx" }).props.className,
    ).toContain("bg-menu");
    expect(AppContextMenuItem({ children: "Item" }).props.className).toContain(
      "focus:bg-menu-hover",
    );
    expect(
      AppDialogDescription({ children: "Desc" }).props.className,
    ).toContain("text-pretty");

    const alertEl = AppAlertDialogContent({ children: "Alert Body" });
    const countOverlayScopes = (node: unknown): number => {
      if (!node || typeof node !== "object") return 0;
      if (Array.isArray(node)) {
        return node.reduce((sum, item) => sum + countOverlayScopes(item), 0);
      }
      const el = node as { type?: unknown; props?: { children?: unknown } };
      const self =
        typeof el.type === "function" && el.type.name === "OverlayModalScope"
          ? 1
          : 0;
      return self + countOverlayScopes(el.props?.children);
    };
    expect(countOverlayScopes(alertEl)).toBe(1);
    const uiAlertEl = (
      alertEl.type as (props: unknown) => {
        props?: { children?: unknown };
      }
    )(alertEl.props);
    const alertPopup = Array.isArray(uiAlertEl.props?.children)
      ? uiAlertEl.props.children[1]
      : null;
    const alertPopupClass =
      (alertPopup as { props?: { className?: string } } | null)?.props
        ?.className ?? "";
    expect(alertPopupClass).toContain("flex-col");
    expect(alertPopupClass).not.toContain("grid ");
    const alertBackdrop = Array.isArray(uiAlertEl.props?.children)
      ? uiAlertEl.props.children[0]
      : null;
    expect(
      (alertBackdrop as { props?: { className?: string } } | null)?.props
        ?.className ?? "",
    ).not.toContain("backdrop-blur");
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
    expect(compactToggleHtml).toContain("data-unchecked:bg-switch-track-off");
    expect(compactToggleHtml).toContain("data-checked:bg-switch-track-on");
    expect(compactToggleHtml).toContain("bg-switch-thumb");
    expect(compactToggleHtml).toContain("motion-reduce:transition-none");
    expect(compactToggleHtml).not.toContain("dark:");
    expect(compactToggleHtml).toContain("data-checked:hover:bg-primary-hover");
    expect(compactToggleHtml).not.toContain("data-unchecked:bg-primary/30");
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
    expect(destructiveBtnHtml).toContain("focus-visible:ring-ring/50");
    expect(destructiveBtnHtml).toContain("focus-visible:border-ring");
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

  test("ShellSidebarHeader aligns top-left coordinates across platforms and motion facade re-exports CollapsibleTrigger", () => {
    const winHeaderHtml = renderToStaticMarkup(
      createElement(ShellSidebarHeader, { platform: "windows" }),
    );
    const winHeaderTag =
      winHeaderHtml.match(
        /<div[^>]*data-testid="shell-sidebar-header"[^>]*>/,
      )?.[0] ?? "";
    expect(winHeaderTag).toContain("data-tauri-drag-region");
    expect(winHeaderTag).toContain("mt-1.5");
    expect(winHeaderTag).toContain("h-12");
    expect(winHeaderTag).toContain("px-3");
    expect(winHeaderTag).toContain("justify-start");
    expect(winHeaderTag).not.toContain("justify-center");
    expect(winHeaderTag).not.toContain("pl-20");
    expect(winHeaderHtml).toContain('data-testid="brand-badge"');

    const macHeaderHtml = renderToStaticMarkup(
      createElement(
        ShellSidebarHeader,
        { platform: "macos" },
        createElement("span", { "data-testid": "custom-toggle" }, "Toggle"),
      ),
    );
    expect(macHeaderHtml).toContain("mt-1");
    expect(macHeaderHtml).not.toContain("mt-1.5");
    expect(macHeaderHtml).toContain("pl-20");
    expect(macHeaderHtml).toContain("justify-start");
    expect(macHeaderHtml).toContain('data-testid="custom-toggle"');
    expect(macHeaderHtml).not.toContain('data-testid="brand-badge"');

    const linuxHeaderHtml = renderToStaticMarkup(
      createElement(ShellSidebarHeader, { platform: "linux" }),
    );
    expect(linuxHeaderHtml).toContain("mt-1");
    expect(linuxHeaderHtml).not.toContain("mt-1.5");
    expect(linuxHeaderHtml).not.toContain("pl-20");

    const collapsibleWithTriggerHtml = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: true },
        createElement(CollapsibleTrigger, null, "Toggle"),
        createElement(SmoothCollapsibleContent, null, "Body"),
      ),
    );
    expect(collapsibleWithTriggerHtml).toContain("Toggle");
    expect(collapsibleWithTriggerHtml).toContain("pamu-collapsible-panel");

    expect(stripWindowsVerbatimPrefix("\\\\?\\C:\\workspace\\demo")).toBe(
      "C:\\workspace\\demo",
    );
    expect(stripWindowsVerbatimPrefix("C:\\workspace\\demo")).toBe(
      "C:\\workspace\\demo",
    );
    expect(stripWindowsVerbatimPrefix("/workspace/demo")).toBe(
      "/workspace/demo",
    );
  });

  test("WindowControls reads transient windowMaximized from useLayoutStore and ShellSidebarFooter drops compact-rail branches", () => {
    try {
      installFakeTauriBridge({ isTauri: true });
      useSettingsStore.setState({
        hostInfo: { ...INITIAL_HOST_INFO, platform: "windows" },
      });

      useLayoutStore.getState().setWindowMaximized(true);
      expect(useLayoutStore.getState().windowMaximized).toBe(true);

      resetAppStateForTests();
      expect(useLayoutStore.getState().windowMaximized).toBe(false);

      installFakeTauriBridge({ isTauri: true });
      useSettingsStore.setState({
        hostInfo: { ...INITIAL_HOST_INFO, platform: "windows" },
      });
      const controlsHtml = renderToStaticMarkup(
        createElement(I18nextProvider, { i18n }, createElement(WindowControls)),
      );
      expect(controlsHtml).toContain('data-testid="window-controls"');
      expect(controlsHtml).toContain(
        `aria-label="${i18n.t("titlebar.minimize")}"`,
      );
      expect(controlsHtml).toContain(
        `aria-label="${i18n.t("titlebar.maximize")}"`,
      );
      expect(controlsHtml).toContain(
        `aria-label="${i18n.t("titlebar.close")}"`,
      );
      expect(controlsHtml).toContain("hover:bg-destructive-solid");

      const footerHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            { delay: 300 },
            createElement(ShellSidebarFooter, {
              theme: "system",
              onSelectTheme: () => {},
              settingsActive: true,
              onOpenSettings: () => {},
            }),
          ),
        ),
      );
      expect(footerHtml).toContain('data-testid="shell-sidebar-footer"');
      expect(footerHtml).toContain('aria-current="page"');
      expect(footerHtml).toContain(
        `aria-label="${i18n.t("settings.backToWorkspace")}"`,
      );
      expect(footerHtml).not.toContain("lucide-laptop");
      expect(footerHtml).not.toContain("disabled=");

      const workspaceFooterHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            { delay: 300 },
            createElement(ShellSidebarFooter, {
              theme: "system",
              onSelectTheme: () => {},
              settingsActive: false,
              onOpenSettings: () => {},
            }),
          ),
        ),
      );
      expect(workspaceFooterHtml).toContain(
        `aria-label="${i18n.t("sidebar.settings")}"`,
      );
      expect(workspaceFooterHtml).not.toContain('aria-current="page"');
      expect(footerHtml).not.toContain("hidden lg:flex");
      expect(footerHtml).not.toContain("lg:flex-row");
    } finally {
      resetAppStateForTests();
    }
  });

  test("SettingsLayout resource primitives render tabular counts and dashed empty states", () => {
    const headerHtml = renderToStaticMarkup(
      createElement(SettingsResourceGroupHeader, {
        title: "Configured",
        count: 3,
        actions: createElement(Button, { variant: "outline" }, "New"),
      }),
    );
    expect(headerHtml).toContain("Configured");
    expect(headerHtml).toContain("tabular-nums");
    expect(headerHtml).toContain("3");
    expect(headerHtml).toContain('data-variant="outline"');

    const emptyHtml = renderToStaticMarkup(
      createElement(SettingsDashedEmptyState, {
        testId: "res-empty",
        title: "No servers",
        description: "Add one to start.",
        action: createElement(Button, { variant: "default" }, "Add"),
      }),
    );
    expect(emptyHtml).toContain('data-testid="res-empty"');
    expect(emptyHtml).toContain("border-dashed");
    expect(emptyHtml).toContain("No servers");
    expect(emptyHtml).toContain("Add one to start.");
    expect(emptyHtml).toContain('data-variant="default"');
  });
});
