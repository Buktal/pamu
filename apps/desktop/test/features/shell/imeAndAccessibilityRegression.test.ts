/**
 * Cross-platform CJK IME composition and accessibility contract regressions.
 * Verifies `isImeComposing` across WebView2/WKWebView/WebKitGTK signals (`isComposing`,
 * `keyCode === 229`, `key === "Process"`), confirms shortcuts and submit chords yield during
 * composition, audits all production UI `Enter` handlers for IME guards, and verifies core
 * shell semantic landmarks and ARIA attributes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { HostPlatform } from "@pamu/contracts";
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Input } from "@/components/ui/input";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import { ApprovalInteractionCard } from "@/features/threads/interactions/ApprovalInteractionCard";
import { ThreadSearchBar } from "@/features/threads/timeline/ThreadSearchBar";
import i18n from "@/i18n";
import {
  createShortcutRegistry,
  isImeComposing,
  isModEnterSubmit,
  matchAppShortcut,
} from "@/lib/shortcuts";
import { useNavigationStore } from "@/state";

const UI_ROOT = resolve(import.meta.dir, "..", "..", "..", "ui");

// Creates a minimal KeyboardEvent-like object for deterministic IME and shortcut unit tests.
function makeKeyEvent(
  overrides: Partial<{
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    isComposing: boolean;
    keyCode: number;
  }> = {},
): KeyboardEvent {
  return {
    key: "Enter",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  } as unknown as KeyboardEvent;
}

// Recursively collects all `.ts` and `.tsx` source files under `dir`.
function collectUiSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "ui") continue; // Skip third-party shadcn primitives directory.
      results.push(...collectUiSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      results.push(full);
    }
  }
  return results;
}

// Expands a function component inside `I18nextProvider` and finds the first descendant matching `predicate`.
function findRenderedElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findRenderedElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  if (typeof el.type === "function") {
    const fn = el.type as (props: Record<string, unknown>) => ReactNode;
    let expanded: ReactNode = null;
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(() => {
          expanded = fn(el.props);
          return null;
        }),
      ),
    );
    return findRenderedElement(expanded, predicate);
  }
  return findRenderedElement(el.props.children as ReactNode, predicate);
}

// Wraps a KeyboardEvent-like object into a React SyntheticEvent-compatible shape for component keydown handlers.
function makeSyntheticKeyEvent(
  overrides: Parameters<typeof makeKeyEvent>[0] = {},
) {
  const nativeEvent = makeKeyEvent(overrides);
  return {
    ...nativeEvent,
    nativeEvent,
    target: null,
    preventDefault: () => {},
    stopPropagation: () => {},
  };
}

afterEach(() => {
  useNavigationStore.setState({
    settingsSection: "general",
    settingsSearch: "",
  });
});

describe("CJK IME composition protection across WebView2, WKWebView, and WebKitGTK", () => {
  test("detects active IME composition via isComposing, keyCode 229, or Process key", () => {
    expect(isImeComposing(makeKeyEvent({ isComposing: true }))).toBe(true);
    expect(isImeComposing(makeKeyEvent({ keyCode: 229 }))).toBe(true);
    expect(isImeComposing(makeKeyEvent({ key: "Process" }))).toBe(true);
    expect(isImeComposing(makeKeyEvent({ key: "Enter", keyCode: 13 }))).toBe(
      false,
    );
  });

  test("app shortcuts and Mod+Enter submit chords yield under every IME signal on all platforms", () => {
    const platforms: HostPlatform[] = ["windows", "macos", "linux"];
    const imeSignals = [
      { isComposing: true },
      { keyCode: 229 },
      { key: "Process" },
    ];

    for (const platform of platforms) {
      const mod = platform === "macos" ? { metaKey: true } : { ctrlKey: true };
      expect(
        matchAppShortcut(makeKeyEvent({ key: "k", ...mod }), platform),
      ).toBe("search-threads");
      expect(
        isModEnterSubmit(makeKeyEvent({ key: "Enter", ...mod }), platform),
      ).toBe(true);

      const registry = createShortcutRegistry();
      let fired = 0;
      registry.register("search-threads", () => {
        fired += 1;
      });

      for (const signal of imeSignals) {
        const shortcutEvent = makeKeyEvent({ key: "k", ...mod, ...signal });
        expect(matchAppShortcut(shortcutEvent, platform)).toBeNull();
        expect(
          registry.dispatch(shortcutEvent, { platform, modalOpen: false }),
        ).toBeNull();
        expect(
          isModEnterSubmit(
            makeKeyEvent({ key: "Enter", ...mod, ...signal }),
            platform,
          ),
        ).toBe(false);
      }
      expect(fired).toBe(0);
    }
  });

  test("static audit: every production UI Enter key handler guards against IME composition locally", () => {
    const files = collectUiSourceFiles(UI_ROOT);
    const missingGuard: string[] = [];
    const enterKeyPattern = /\b\w+\.key\s*===\s*["']Enter["']/g;

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const lines = source.split(/\r?\n/);
      for (const match of source.matchAll(enterKeyPattern)) {
        const lineIndex =
          source.slice(0, match.index).split(/\r?\n/).length - 1;
        const windowStart = Math.max(0, lineIndex - 25);
        const windowEnd = Math.min(lines.length, lineIndex + 5);
        const snippet = lines.slice(windowStart, windowEnd).join("\n");
        const hasGuard =
          snippet.includes("isImeComposing") ||
          snippet.includes("isModEnterSubmit") ||
          snippet.includes("editor.isComposing") ||
          snippet.includes("shouldSuppressImeKeyEvent");
        if (!hasGuard) {
          missingGuard.push(
            `${relative(UI_ROOT, file).split("\\").join("/")}:${lineIndex + 1}`,
          );
        }
      }
    }

    expect(missingGuard).toEqual([]);
  });

  test("ThreadSearchBar and ApprovalInteractionCard keydown handlers yield during IME composition", async () => {
    await i18n.changeLanguage("zh-CN");
    const imeSignals = [
      { isComposing: true },
      { keyCode: 229 },
      { key: "Process" },
    ];

    let nextCount = 0;
    let closeCount = 0;
    const searchTree = createElement(ThreadSearchBar, {
      query: "中文",
      matchCount: 3,
      activeMatchIndex: 0,
      focusNonce: 0,
      onQueryChange: () => {},
      onNext: () => {
        nextCount += 1;
      },
      onPrev: () => {},
      onClose: () => {
        closeCount += 1;
      },
    });
    const searchInput = findRenderedElement(
      searchTree,
      (el) =>
        (el.type === "input" || el.type === Input) &&
        typeof el.props.onKeyDown === "function",
    );
    expect(searchInput).not.toBeNull();
    const searchKeyDown = searchInput?.props.onKeyDown as (e: unknown) => void;
    for (const signal of imeSignals) {
      searchKeyDown(makeSyntheticKeyEvent({ key: "Enter", ...signal }));
      searchKeyDown(makeSyntheticKeyEvent({ key: "Escape", ...signal }));
    }
    expect(nextCount).toBe(0);
    expect(closeCount).toBe(0);
    searchKeyDown(makeSyntheticKeyEvent({ key: "Enter" }));
    searchKeyDown(makeSyntheticKeyEvent({ key: "Escape" }));
    expect(nextCount).toBe(1);
    expect(closeCount).toBe(1);

    let responses = 0;
    const approvalTree = createElement(ApprovalInteractionCard, {
      request: {
        id: "req-ime",
        turnId: "00000000-0000-0000-0000-000000000002",
        kind: "approval",
        title: "Run shell command",
        detail: "Execute git status in workspace",
        options: [
          { id: "allow", label: "Allow once", description: null },
          { id: "deny", label: "Deny", description: null },
        ],
        subagentOrigin: null,
      },
      submitting: false,
      queueCount: 1,
      errorMessage: null,
      onRespond: () => {
        responses += 1;
      },
    });
    const approvalSection = findRenderedElement(
      approvalTree,
      (el) => el.type === "section" && typeof el.props.onKeyDown === "function",
    );
    expect(approvalSection).not.toBeNull();
    const approvalKeyDown = approvalSection?.props.onKeyDown as (
      e: unknown,
    ) => void;
    for (const signal of imeSignals) {
      approvalKeyDown(makeSyntheticKeyEvent({ key: "Escape", ...signal }));
    }
    expect(responses).toBe(0);
    approvalKeyDown(makeSyntheticKeyEvent({ key: "Escape" }));
    expect(responses).toBe(1);

    // Round 11: direct 1-9 shortcut ignores Shift and events from non-option utility controls.
    let digitResponses = 0;
    const digitCard = createElement(ApprovalInteractionCard, {
      request: {
        id: "req-digit",
        turnId: "00000000-0000-0000-0000-000000000003",
        kind: "approval",
        title: "Run shell command",
        detail: "echo ok",
        options: [
          { id: "allow", label: "Allow once", description: null },
          { id: "deny", label: "Deny", description: null },
        ],
        subagentOrigin: null,
      },
      submitting: false,
      queueCount: 1,
      errorMessage: null,
      onRespond: () => {
        digitResponses += 1;
      },
    });
    const digitSection = findRenderedElement(
      digitCard,
      (el) => el.type === "section" && typeof el.props.onKeyDown === "function",
    );
    const digitKeyDown = digitSection?.props.onKeyDown as (e: unknown) => void;
    const utilityTarget = {
      tagName: "BUTTON",
      isContentEditable: false,
      closest: () => null,
    };
    digitKeyDown({
      ...makeSyntheticKeyEvent({ key: "1", shiftKey: true }),
      target: utilityTarget,
    });
    digitKeyDown({
      ...makeSyntheticKeyEvent({ key: "1" }),
      target: utilityTarget,
    });
    expect(digitResponses).toBe(0);
    digitKeyDown({
      ...makeSyntheticKeyEvent({ key: "1" }),
      target: {
        tagName: "BUTTON",
        isContentEditable: false,
        closest: (selector: string) =>
          selector.includes("data-approval-options") ? {} : null,
      },
    });
    expect(digitResponses).toBe(1);
  });
});

describe("Core shell accessibility landmarks and ARIA contracts", () => {
  test("SettingsSidebar renders aside/nav landmarks, labeled search input, and aria-current active section", async () => {
    await i18n.changeLanguage("zh-CN");
    useNavigationStore.setState({ settingsSection: "data-storage" });

    const html = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(SettingsSidebar)),
    );

    expect(html).toContain("<aside");
    expect(html).toContain('aria-label="设置"');
    expect(html).toContain("<nav");
    expect(html).toContain('aria-label="搜索设置"');
    expect(html).toContain('aria-current="page"');
  });

  test("ThreadSearchBar renders semantic <search> landmark and labeled navigation controls", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ThreadSearchBar, {
          query: "测试",
          matchCount: 3,
          activeMatchIndex: 0,
          focusNonce: 0,
          onQueryChange: () => {},
          onNext: () => {},
          onPrev: () => {},
          onClose: () => {},
        }),
      ),
    );

    expect(html).toContain("<search");
    expect(html).toContain("aria-label=");
    expect(html).toContain('type="button"');
  });

  test("ApprovalInteractionCard renders labeled section landmark and explicit option buttons", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ApprovalInteractionCard, {
          request: {
            id: "req-1",
            turnId: "00000000-0000-0000-0000-000000000002",
            kind: "approval",
            title: "Run shell command",
            detail: "Execute git status in workspace",
            options: [
              { id: "allow", label: "Allow once", description: null },
              { id: "deny", label: "Deny", description: null },
            ],
            subagentOrigin: null,
          },
          submitting: false,
          queueCount: 1,
          errorMessage: null,
          onRespond: () => {},
        }),
      ),
    );

    expect(html).toContain("<section");
    expect(html).toContain("aria-label=");
    expect(html).toContain("Allow once");
    expect(html).toContain("Deny");
  });
});
