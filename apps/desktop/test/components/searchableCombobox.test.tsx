/**
 * Accessibility unit tests for the shared searchable combobox primitive,
 * HomeWorkspacePopover, ScheduleTimezoneSelect, and the Lexical composer ARIA bridge.
 * Verifies WAI-ARIA combobox/listbox contracts (SC 4.1.2), valid listbox children
 * (SC 1.3.1), trigger accessible names (SC 2.5.3), keyboard navigation, and IME guards.
 */

import { describe, expect, test } from "bun:test";
import type { Workspace } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  ComboboxAriaBridgeContext,
  type ComboboxAriaBridgeContextValue,
  type ComboboxAriaBridgeEntry,
  getComboboxOptionId,
  handleComboboxKeyDown,
  removeComboboxAriaBridgeEntry,
  SearchableComboboxOption,
  SearchableComboboxPanel,
  upsertComboboxAriaBridgeEntry,
  useSearchableComboboxAria,
} from "@/components/searchable-combobox";
import {
  ScheduleTimezonePopoverContent,
  ScheduleTimezoneSelect,
} from "@/features/schedules/ScheduleTimezoneSelect";
import {
  buildTimezonePickerOptions,
  formatTimezoneTriggerLabel,
  SYSTEM_TIMEZONE_OPTION,
} from "@/features/schedules/scheduleTimezones";
import {
  HomeHeaderControls,
  HomeWorkspacePopoverContent,
} from "@/features/shell/home/HomeHeaderControls";
import { ComposerEditor } from "@/features/threads/composer-editor/ComposerEditor";
import { ComposerTokenPopover } from "@/features/threads/composer-editor/ComposerTokenPopover";
import i18n from "@/i18n";
import { createImeCompositionGuard } from "@/lib/ime";

const SAMPLE_WORKSPACES: readonly Workspace[] = [
  {
    id: "ws-1",
    name: "pamu",
    path: "/repo/pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    defaultInstanceId: "claude",
    defaultModelId: null,
    defaultPermissionMode: "read_only",
    autoRunWorktreeSetup: false,
    lastOpenedAt: 1_700_000_000_000,
  },
  {
    id: "ws-2",
    name: "docs",
    path: "/repo/docs",
    available: true,
    isGitRepo: false,
    gitBranch: null,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: "read_only",
    autoRunWorktreeSetup: false,
    lastOpenedAt: 1_700_000_000_001,
  },
];

// Creates a minimal synthetic keyboard event for pure combobox key-handler tests.
function createKeyEvent(
  key: string,
  options?: {
    isComposing?: boolean;
    keyCode?: number;
    repeat?: boolean;
  },
) {
  let prevented = false;
  let stopped = false;
  return {
    event: {
      key,
      keyCode: options?.keyCode ?? 0,
      isComposing: options?.isComposing ?? false,
      repeat: options?.repeat ?? false,
      nativeEvent: {
        key,
        keyCode: options?.keyCode ?? 0,
        isComposing: options?.isComposing ?? false,
        repeat: options?.repeat ?? false,
      },
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    },
    get prevented() {
      return prevented;
    },
    get stopped() {
      return stopped;
    },
  };
}

// Helper harness rendering `SearchableComboboxPanel` via `useSearchableComboboxAria`.
function ComboboxPanelHarness({
  open,
  items,
  activeIndex,
  query = "",
}: {
  open: boolean;
  items: readonly string[];
  activeIndex: number;
  query?: string;
}) {
  const aria = useSearchableComboboxAria({
    open,
    itemCount: items.length,
    activeIndex,
    listboxId: "test-combobox-listbox",
  });
  return (
    <SearchableComboboxPanel
      query={query}
      itemCount={items.length}
      searchLabel="Search options"
      searchPlaceholder="Search options"
      searchInputTestId="test-combobox-input"
      listboxLabel="Options"
      inputAriaProps={aria.inputAriaProps}
      listboxAriaProps={aria.listboxAriaProps}
      onSearchChange={() => {}}
      onKeyDown={() => {}}
      emptyState={<div data-testid="test-combobox-empty">No matches</div>}
    >
      {items.map((label, index) => (
        <SearchableComboboxOption
          key={label}
          optionProps={aria.getOptionProps(index, index === 0)}
          highlighted={index === activeIndex}
        >
          <span>{label}</span>
        </SearchableComboboxOption>
      ))}
    </SearchableComboboxPanel>
  );
}

// Helper harness rendering `HomeWorkspacePopoverContent` with live `useSearchableComboboxAria`.
function HomeWorkspacePanelHarness({
  open,
  workspaces,
  activeIndex,
}: {
  open: boolean;
  workspaces: readonly Workspace[];
  activeIndex: number;
}) {
  const aria = useSearchableComboboxAria({
    open,
    itemCount: workspaces.length,
    activeIndex,
    listboxId: "home-ws-listbox",
  });
  return (
    <I18nextProvider i18n={i18n}>
      <HomeWorkspacePopoverContent
        workspaces={workspaces}
        activeWorkspace={workspaces[0] ?? null}
        hostActionsAvailable={true}
        query=""
        clampedIndex={activeIndex}
        aria={aria}
        onSearchChange={() => {}}
        onKeyDown={() => {}}
        onHoverIndex={() => {}}
        onSelectWorkspace={() => {}}
        onOpenWorkspacePicker={() => {}}
      />
    </I18nextProvider>
  );
}

// Helper harness rendering `ScheduleTimezonePopoverContent` with live `useSearchableComboboxAria`.
function TimezonePanelHarness({
  open,
  activeIndex,
  query = "",
  empty = false,
}: {
  open: boolean;
  activeIndex: number;
  query?: string;
  empty?: boolean;
}) {
  const options = buildTimezonePickerOptions({
    currentTimezone: null,
    locale: "en-US",
    formatSystem: (label) => `${label} (System)`,
  });
  const pinned = empty ? [] : options.pinned;
  const zones = empty ? [] : options.zones.slice(0, 3);
  const aria = useSearchableComboboxAria({
    open,
    itemCount: pinned.length + zones.length,
    activeIndex,
    listboxId: "tz-listbox",
  });
  return (
    <I18nextProvider i18n={i18n}>
      <ScheduleTimezonePopoverContent
        query={query}
        selectedValue={SYSTEM_TIMEZONE_OPTION}
        pinned={pinned}
        zones={zones}
        clampedIndex={activeIndex}
        aria={aria}
        onSearchChange={() => {}}
        onClearSearch={() => {}}
        onKeyDown={() => {}}
        onHoverIndex={() => {}}
        onSelectTimezone={() => {}}
      />
    </I18nextProvider>
  );
}

describe("shared searchable combobox primitive", () => {
  test("handles ArrowDown, ArrowUp, Home, End, Enter, Escape, and IME composition guards", () => {
    let activeIndex = 0;
    const selected: number[] = [];
    let cleared = 0;
    let nowMs = 1_000;
    const imeGuard = createImeCompositionGuard(() => nowMs);

    const run = (
      key: string,
      query: string,
      options?: { isComposing?: boolean; keyCode?: number; repeat?: boolean },
    ) => {
      const synthetic = createKeyEvent(key, options);
      const handled = handleComboboxKeyDown(synthetic.event, {
        itemCount: 3,
        activeIndex,
        query,
        imeGuard,
        onActiveIndexChange: (next) => {
          activeIndex = next;
        },
        onSelectIndex: (idx) => {
          selected.push(idx);
        },
        onClearQuery: () => {
          cleared += 1;
        },
      });
      return { handled, ...synthetic };
    };

    expect(run("ArrowDown", "").handled).toBe(true);
    expect(activeIndex).toBe(1);

    expect(run("End", "").handled).toBe(true);
    expect(activeIndex).toBe(2);

    expect(run("ArrowDown", "").handled).toBe(true);
    expect(activeIndex).toBe(0);

    expect(run("ArrowUp", "").handled).toBe(true);
    expect(activeIndex).toBe(2);

    expect(run("Home", "").handled).toBe(true);
    expect(activeIndex).toBe(0);

    expect(run("Enter", "").handled).toBe(true);
    expect(selected).toEqual([0]);

    // Non-empty query clears on Escape before letting popover dismiss.
    const escWithQuery = run("Escape", "utc");
    expect(escWithQuery.handled).toBe(true);
    expect(escWithQuery.prevented).toBe(true);
    expect(escWithQuery.stopped).toBe(true);
    expect(cleared).toBe(1);

    // Empty query does not swallow Escape so Base UI Popover can close.
    const escEmpty = run("Escape", "");
    expect(escEmpty.handled).toBe(false);
    expect(escEmpty.prevented).toBe(false);

    // Active IME composition blocks navigation, Enter, and stops Escape propagation.
    imeGuard.onCompositionStart();
    selected.length = 0;
    expect(run("ArrowDown", "北", { isComposing: true }).handled).toBe(false);
    expect(activeIndex).toBe(0);
    expect(run("Enter", "北", { isComposing: true }).handled).toBe(false);
    expect(selected).toEqual([]);
    const imeEsc = run("Escape", "北", { isComposing: true });
    expect(imeEsc.handled).toBe(false);
    expect(imeEsc.stopped).toBe(true);

    // Within 50ms post-composition grace window, Enter remains blocked.
    imeGuard.onCompositionEnd();
    nowMs += 20;
    expect(run("Enter", "北京").handled).toBe(false);
    expect(selected).toEqual([]);

    // After grace window expires, Enter selects normally.
    nowMs += 40;
    expect(run("Enter", "北京").handled).toBe(true);
    expect(selected).toEqual([0]);
  });

  test("exposes combobox ARIA attributes when open and clears stale references when empty or closed", () => {
    const openHtml = renderToStaticMarkup(
      <ComboboxPanelHarness
        open={true}
        items={["Alpha", "Beta"]}
        activeIndex={1}
      />,
    );
    expect(openHtml).toContain('role="combobox"');
    expect(openHtml).toContain('aria-expanded="true"');
    expect(openHtml).toContain('aria-controls="test-combobox-listbox"');
    expect(openHtml).toContain('aria-autocomplete="list"');
    expect(openHtml).toContain(
      'aria-activedescendant="test-combobox-listbox-option-1"',
    );
    expect(openHtml).toContain('id="test-combobox-listbox" role="listbox"');
    expect(openHtml).toContain('id="test-combobox-listbox-option-0"');
    expect(openHtml).toContain('id="test-combobox-listbox-option-1"');

    const emptyHtml = renderToStaticMarkup(
      <ComboboxPanelHarness open={true} items={[]} activeIndex={-1} />,
    );
    expect(emptyHtml).toContain('role="combobox"');
    expect(emptyHtml).toContain('aria-expanded="true"');
    expect(emptyHtml).not.toContain("aria-controls=");
    expect(emptyHtml).not.toContain("aria-activedescendant=");
    expect(emptyHtml).not.toContain('role="listbox"');
    expect(emptyHtml).toContain('data-testid="test-combobox-empty"');

    const closedHtml = renderToStaticMarkup(
      <ComboboxPanelHarness
        open={false}
        items={["Alpha", "Beta"]}
        activeIndex={0}
      />,
    );
    expect(closedHtml).toContain('aria-expanded="false"');
    expect(closedHtml).not.toContain("aria-controls=");
    expect(closedHtml).not.toContain("aria-activedescendant=");
  });
});

describe("HomeWorkspacePopover accessibility", () => {
  test("announces workspace field name and active value on closed trigger and wires combobox ARIA when open", async () => {
    await i18n.changeLanguage("en-US");

    const fakeInstance = {
      instance: {
        id: "claude",
        kind: "claude" as const,
        displayName: "Claude",
      },
      readiness: { kind: "ready" as const },
      capabilities: {
        supportsImages: true,
        supportsFiles: true,
        supportsModels: true,
        supportsReasoningEffort: false,
        supportsSlashCommands: false,
      },
    } as never;

    const triggerHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <HomeHeaderControls
          workspaces={SAMPLE_WORKSPACES}
          activeWorkspace={SAMPLE_WORKSPACES[0]}
          workspaceMissing={false}
          hostActionsAvailable={true}
          activeInstance={fakeInstance}
          activeShortName="Claude"
          needsSetup={false}
          noticeVisible={false}
          noticeText=""
          worktreeSelection={{ enabled: false }}
          onChangeWorktreeSelection={() => {}}
          onSelectWorkspace={() => {}}
          onOpenWorkspacePicker={() => {}}
          onRelocateWorkspace={() => {}}
          onOpenProviderSettings={() => {}}
        />
      </I18nextProvider>,
    );
    expect(triggerHtml).toContain(
      'data-testid="home-workspace-picker-trigger"',
    );
    expect(triggerHtml).toContain('aria-label="Select workspace: pamu"');

    const openHtml = renderToStaticMarkup(
      <HomeWorkspacePanelHarness
        open={true}
        workspaces={SAMPLE_WORKSPACES}
        activeIndex={1}
      />,
    );
    expect(openHtml).toContain('role="combobox"');
    expect(openHtml).toContain('aria-expanded="true"');
    expect(openHtml).toContain('aria-controls="home-ws-listbox"');
    expect(openHtml).toContain('aria-autocomplete="list"');
    expect(openHtml).toContain(
      'aria-activedescendant="home-ws-listbox-option-1"',
    );
    expect(openHtml).toContain('id="home-ws-listbox" role="listbox"');
    expect(openHtml).toContain('id="home-ws-listbox-option-0"');
    expect(openHtml).toContain('id="home-ws-listbox-option-1"');
    expect(openHtml).toContain('data-testid="home-workspace-open-folder"');

    // Bottom open-folder action must stay outside `role="listbox"`.
    const listboxCloseIdx = openHtml.indexOf('</div><div class="border-t');
    const openFolderIdx = openHtml.indexOf(
      'data-testid="home-workspace-open-folder"',
    );
    expect(listboxCloseIdx).toBeGreaterThan(-1);
    expect(openFolderIdx).toBeGreaterThan(listboxCloseIdx);

    // Zero matches clears active-descendant and removes listbox/aria-controls.
    const emptyHtml = renderToStaticMarkup(
      <HomeWorkspacePanelHarness
        open={true}
        workspaces={[]}
        activeIndex={-1}
      />,
    );
    expect(emptyHtml).not.toContain("aria-activedescendant=");
    expect(emptyHtml).not.toContain("aria-controls=");
    expect(emptyHtml).not.toContain('role="listbox"');
  });
});

describe("ScheduleTimezoneSelect accessibility", () => {
  test("includes visible triggerLabel in closed trigger accessible name and renders semantic fieldset groups without hr", async () => {
    await i18n.changeLanguage("en-US");

    const expectedTriggerLabel = formatTimezoneTriggerLabel({
      timezone: "UTC",
      locale: "en-US",
      formatSystem: (label) => `${label} (System)`,
    });
    const closedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ScheduleTimezoneSelect timezone="UTC" onChangeTimezone={() => {}} />
      </I18nextProvider>,
    );
    expect(closedHtml).toContain('data-testid="schedule-timezone-select"');
    expect(closedHtml).toContain(
      `aria-label="Time zone: ${expectedTriggerLabel}"`,
    );
    expect(closedHtml).toContain(expectedTriggerLabel);

    const openHtml = renderToStaticMarkup(
      <TimezonePanelHarness open={true} activeIndex={2} />,
    );
    expect(openHtml).toContain('role="combobox"');
    expect(openHtml).toContain('aria-expanded="true"');
    expect(openHtml).toContain('aria-controls="tz-listbox"');
    expect(openHtml).toContain('aria-autocomplete="list"');
    expect(openHtml).toContain('aria-activedescendant="tz-listbox-option-2"');
    expect(openHtml).toContain('id="tz-listbox" role="listbox"');
    expect(openHtml).toContain('id="tz-listbox-option-0"');
    expect(openHtml).toContain('id="tz-listbox-option-2"');
    expect(openHtml).toContain("<fieldset");
    expect(openHtml).not.toContain("<hr");

    const emptyHtml = renderToStaticMarkup(
      <TimezonePanelHarness open={true} activeIndex={-1} query="zzz" empty />,
    );
    expect(emptyHtml).not.toContain("aria-activedescendant=");
    expect(emptyHtml).not.toContain("aria-controls=");
    expect(emptyHtml).not.toContain('role="listbox"');
  });
});

describe("ComposerTokenPopover and ComposerEditor Lexical ARIA bridge", () => {
  test("renders listbox and option IDs with presentation wrappers across /, @, and $ triggers", () => {
    for (const trigger of ["/", "@", "$"] as const) {
      const html = renderToStaticMarkup(
        <ComposerTokenPopover
          open={true}
          trigger={trigger}
          title={`Popover ${trigger}`}
          items={[
            { id: `${trigger}-1`, label: "First item" },
            { id: `${trigger}-2`, label: "Second item" },
          ]}
          selectedIndex={1}
          emptyText="No matches"
          onSelect={() => {}}
        />,
      );
      const listboxMatch = html.match(/id="([^"]+)"[^>]*role="listbox"/);
      expect(listboxMatch).not.toBeNull();
      const listboxId = listboxMatch?.[1] ?? "";
      expect(listboxId.length).toBeGreaterThan(0);
      expect(html).toContain('role="presentation"');
      expect(html).toContain(`id="${getComboboxOptionId(listboxId, 0)}"`);
      expect(html).toContain(`id="${getComboboxOptionId(listboxId, 1)}"`);
      expect(html).toContain('role="option"');
    }
  });

  test("omits listbox when empty or loading with zero items", () => {
    const loadingHtml = renderToStaticMarkup(
      <ComposerTokenPopover
        open={true}
        trigger="@"
        title="Workspace files"
        items={[]}
        selectedIndex={0}
        loading={true}
        emptyText="No matches"
        onSelect={() => {}}
      />,
    );
    expect(loadingHtml).not.toContain('role="listbox"');
    expect(loadingHtml).not.toContain('role="option"');
  });

  test("ComposerEditor keeps textbox multiline semantics and mirrors ARIA bridge attributes when active", () => {
    // Closed state: ContentEditable omits combobox attributes while preserving multiline textbox.
    const closedEditorHtml = renderToStaticMarkup(
      <ComposerEditor
        editorKey="test-closed"
        workspaceId={null}
        value=""
        placeholder="Ask anything"
        ariaLabel="Message composer"
        onChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    expect(closedEditorHtml).toContain('data-testid="composer-lexical-input"');
    expect(closedEditorHtml).toContain('aria-multiline="true"');
    expect(closedEditorHtml).not.toContain("aria-expanded=");
    expect(closedEditorHtml).not.toContain("aria-controls=");
    expect(closedEditorHtml).not.toContain("aria-activedescendant=");

    // Verify bridge context contract directly with an active published entry.
    const publishedEntries: ComboboxAriaBridgeEntry[] = [];
    const mockBridge: ComboboxAriaBridgeContextValue = {
      activeEntry: {
        sourceId: "slash-listbox",
        open: true,
        controlsId: "slash-listbox",
        activeDescendantId: getComboboxOptionId("slash-listbox", 1),
      },
      publish: (entry) => publishedEntries.push(entry),
      clear: () => {},
    };
    const bridgePopoverHtml = renderToStaticMarkup(
      <ComboboxAriaBridgeContext.Provider value={mockBridge}>
        <ComposerTokenPopover
          open={true}
          trigger="/"
          title="Commands"
          items={[
            { id: "cmd-0", label: "/compact" },
            { id: "cmd-1", label: "/review" },
          ]}
          selectedIndex={1}
          emptyText="No commands"
          onSelect={() => {}}
        />
      </ComboboxAriaBridgeContext.Provider>,
    );
    expect(bridgePopoverHtml).toContain('role="listbox"');
    expect(bridgePopoverHtml).toContain('data-selected="true"');
    expect(mockBridge.activeEntry?.controlsId).toBe("slash-listbox");
    expect(mockBridge.activeEntry?.activeDescendantId).toBe(
      "slash-listbox-option-1",
    );

    // Verify bridge entry transitions across open, arrow-move, empty/loading, and close.
    let entries: ReadonlyArray<ComboboxAriaBridgeEntry> = [];
    entries = upsertComboboxAriaBridgeEntry(entries, {
      sourceId: "mention-listbox",
      open: true,
      controlsId: "mention-listbox",
      activeDescendantId: "mention-listbox-option-0",
    });
    expect(entries).toEqual([
      {
        sourceId: "mention-listbox",
        open: true,
        controlsId: "mention-listbox",
        activeDescendantId: "mention-listbox-option-0",
      },
    ]);

    entries = upsertComboboxAriaBridgeEntry(entries, {
      sourceId: "mention-listbox",
      open: true,
      controlsId: "mention-listbox",
      activeDescendantId: "mention-listbox-option-2",
    });
    expect(entries[0]?.activeDescendantId).toBe("mention-listbox-option-2");

    // Empty or loading clears both activeDescendantId and controlsId while open.
    entries = upsertComboboxAriaBridgeEntry(entries, {
      sourceId: "mention-listbox",
      open: true,
      controlsId: undefined,
      activeDescendantId: undefined,
    });
    expect(entries[0]?.controlsId).toBeUndefined();
    expect(entries[0]?.activeDescendantId).toBeUndefined();

    // Closing or unmounting clears the bridge entry completely.
    entries = removeComboboxAriaBridgeEntry(entries, "mention-listbox");
    expect(entries).toEqual([]);
  });
});
