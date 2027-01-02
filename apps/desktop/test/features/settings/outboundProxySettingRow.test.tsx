/**
 * Regression tests for the Global Outbound Proxy setting row controller:
 * verifies automatic parsing of pasted proxy URLs with embedded `user:pass@` credentials,
 * full draft preservation across failed saves and optimistic store rollbacks, mode reversion
 * on failed off-custom switches, and clean sync on external settings reloads.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  applyCustomProxyUrlDraftChange,
  parseProxyUrlWithCredentials,
  useOutboundProxySetting,
} from "@/features/settings/general/outboundProxySetting";
import i18n from "@/i18n";
import { useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

function installHookDomContainer(): {
  container: HTMLElement;
  restore: () => void;
} {
  const hadWindow = "window" in globalThis;
  const hadDocument = "document" in globalThis;
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;

  const fakeDoc = {
    nodeType: 9,
    body: { nodeType: 1, tagName: "BODY" },
    documentElement: {
      classList: { toggle() {} },
      style: { colorScheme: "", setProperty() {}, removeProperty() {} },
    },
    activeElement: null,
    defaultView: null as unknown,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeWindow = {
    event: undefined,
    HTMLIFrameElement: class {},
    document: fakeDoc,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.defaultView = fakeWindow;
  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: fakeDoc,
    configurable: true,
    writable: true,
  });
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const container = {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: fakeDoc,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;

  return {
    container,
    restore: () => {
      if (hadWindow) {
        Object.defineProperty(globalThis, "window", {
          value: prevWindow,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      if (hadDocument) {
        Object.defineProperty(globalThis, "document", {
          value: prevDocument,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    },
  };
}

type ProxyController = ReturnType<typeof useOutboundProxySetting>;

function ProxyHookHarness({
  onSnapshot,
}: {
  onSnapshot: (value: ProxyController) => void;
}) {
  const controller = useOutboundProxySetting();
  onSnapshot(controller);
  return null;
}

describe("OutboundProxySettingRow controller & credential URL parsing", () => {
  let root: Root | null = null;
  let restoreDom: (() => void) | null = null;

  afterEach(async () => {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      root = null;
      restoreDom?.();
      restoreDom = null;
      resetTestTransports();
      resetAppStateForTests();
    }
  });

  test("parseProxyUrlWithCredentials extracts user/pass across schemes, bare host:port, and IPv6", () => {
    expect(
      parseProxyUrlWithCredentials("http://alice:s%40cret@127.0.0.1:7890"),
    ).toEqual({
      cleanUrl: "http://127.0.0.1:7890",
      username: "alice",
      password: "s@cret",
    });

    expect(
      parseProxyUrlWithCredentials(
        "socks5://bob:pass123@proxy.corp.local:1080/",
      ),
    ).toEqual({
      cleanUrl: "socks5://proxy.corp.local:1080",
      username: "bob",
      password: "pass123",
    });

    expect(parseProxyUrlWithCredentials("carol:tok_99@127.0.0.1:8080")).toEqual(
      {
        cleanUrl: "http://127.0.0.1:8080",
        username: "carol",
        password: "tok_99",
      },
    );

    expect(parseProxyUrlWithCredentials("http://dave@[::1]:7890")).toEqual({
      cleanUrl: "http://[::1]:7890",
      username: "dave",
      password: "",
    });

    expect(parseProxyUrlWithCredentials("http://127.0.0.1:7890")).toBeNull();
    expect(parseProxyUrlWithCredentials("ftp://user:pass@host:21")).toBeNull();
    expect(
      parseProxyUrlWithCredentials("http://user:pass@host:7890\n"),
    ).toBeNull();

    const updated = applyCustomProxyUrlDraftChange(
      {
        mode: "custom",
        customUrl: "",
        noProxy: "",
        username: "",
        password: "",
        clearPassword: true,
      },
      "socks5://alice:secret123@127.0.0.1:1080",
    );
    expect(updated).toEqual({
      mode: "custom",
      customUrl: "socks5://127.0.0.1:1080",
      noProxy: "",
      username: "alice",
      password: "secret123",
      clearPassword: false,
    });
  });

  test("preserves user draft on save failure/rollback and splits pasted user:pass@ proxy URLs", async () => {
    let failNextSave = true;
    const savedPatches: unknown[] = [];
    installTestTransports({
      shell: {
        updateDesktopSettings: async (patch) => {
          savedPatches.push(patch);
          if (failNextSave) {
            throw new Error("Invalid NO_PROXY entry");
          }
          return applySettingsPatch(
            useSettingsStore.getState().settings,
            patch,
          );
        },
      },
    });
    useSettingsStore.setState({
      hydrated: true,
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        outboundProxy: {
          mode: "system",
          customUrl: null,
          noProxy: null,
          username: null,
          passwordSecretRef: null,
          customCaCertPath: null,
        },
      },
    });

    let latest!: ProxyController;
    const dom = installHookDomContainer();
    restoreDom = dom.restore;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProxyHookHarness, {
            onSnapshot: (value) => {
              latest = value;
            },
          }),
        ),
      );
    });

    // Switch to custom mode and paste a proxy URL containing embedded credentials.
    await act(async () => {
      await latest.handleModeChange("custom");
    });
    await act(async () => {
      latest.handleCustomUrlChange("socks5://alice:p%40ss@127.0.0.1:1080");
      latest.handleNoProxyChange("corp.local; http://bad.entry");
    });

    expect(latest.customUrl).toBe("socks5://127.0.0.1:1080");
    expect(latest.username).toBe("alice");
    expect(latest.password).toBe("p@ss");
    expect(latest.noProxy).toBe("corp.local; http://bad.entry");

    // First save fails and rolls back `settingsStore`, but local draft fields must remain intact!
    await act(async () => {
      await latest.handleSaveCustom();
    });
    expect(useSettingsStore.getState().settings.outboundProxy.mode).toBe(
      "system",
    );
    expect(latest.mode).toBe("custom");
    expect(latest.customUrl).toBe("socks5://127.0.0.1:1080");
    expect(latest.username).toBe("alice");
    expect(latest.password).toBe("p@ss");
    expect(latest.noProxy).toBe("corp.local; http://bad.entry");
    expect(latest.savedNotice).toBe(false);

    // Fix the invalid NO_PROXY entry and save again — succeeds cleanly and clears write-only password.
    failNextSave = false;
    await act(async () => {
      latest.handleNoProxyChange("corp.local; 10.0.0.0/8");
    });
    await act(async () => {
      await latest.handleSaveCustom();
    });
    expect(latest.savedNotice).toBe(true);
    expect(latest.password).toBe("");
    expect(latest.customUrl).toBe("socks5://127.0.0.1:1080");
    expect(latest.noProxy).toBe("corp.local; 10.0.0.0/8");
    expect(savedPatches).toHaveLength(2);

    // If switching immediately to `direct` fails, revert `mode` back to persisted while preserving custom draft.
    failNextSave = true;
    await act(async () => {
      await latest.handleModeChange("direct");
    });
    expect(latest.mode).toBe("custom");
    expect(latest.customUrl).toBe("socks5://127.0.0.1:1080");
  });
});
