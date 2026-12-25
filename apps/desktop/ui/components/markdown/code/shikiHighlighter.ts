/**
 * Worker-backed lazy Shiki syntax highlighter using Pamu's curated mainstream language subset
 * and dual light/dark themes with a bounded 200-entry LRU token cache.
 * Runs in a dedicated Web Worker in browser/Tauri environments and dynamically imports `shiki/core`
 * only in headless runtimes without `Worker` so Shiki never enters the main-thread entry bundle.
 */

import { LRUCache } from "lru-cache";
import type { HighlighterCore, LanguageInput, ThemeInput } from "shiki/core";
import {
  type CuratedLanguageId,
  type CuratedThemeName,
  isCuratedLanguageId,
  SHARED_CODE_THEMES,
  SHIKI_LANGUAGE_ALIASES,
} from "@/components/code-view/shikiCatalog";
import type { ShikiWorkerRequest, ShikiWorkerResponse } from "./shikiWorker";

export type CodeThemeMode = "light" | "dark";

export interface HighlightedCodeToken {
  offset: number;
  content: string;
  color?: string;
  fontStyle?: number;
}

export interface HighlightedCodeLine {
  lineNumber: number;
  tokens: HighlightedCodeToken[];
}

export interface HighlightedCodeResult {
  lines: HighlightedCodeLine[];
}

export const MAX_SHIKI_CACHE_ENTRIES = 200;
const WORKER_IDLE_TTL_MS = 30_000;
const WORKER_REQUEST_TIMEOUT_MS = 10_000;

const SHIKI_THEMES: Record<CodeThemeMode, CuratedThemeName> =
  SHARED_CODE_THEMES;

// Bounded LRU cache holding tokenized Shiki highlight results so long conversation sessions stay capped.
const highlightCache = new LRUCache<string, HighlightedCodeResult>({
  max: MAX_SHIKI_CACHE_ENTRIES,
});

// Fallback local Shiki core instance used solely when Web Workers are unavailable (e.g. Bun tests).
let cacheEpoch = 0;
let fallbackHighlighterPromise: Promise<HighlighterCore> | null = null;
const fallbackLoadedLanguages = new Set<string>();
const fallbackPendingLoads = new Map<string, Promise<boolean>>();

// Shared idle-terminated Web Worker client for browser/Tauri highlighting off the main thread.
let sharedWorker: Worker | null = null;
let workerThemesSent = false;
const workerLoadedLanguages = new Set<string>();
let cachedThemeRegistrations: Promise<ThemeInput[]> | null = null;
const cachedLanguageRegistrations = new Map<string, Promise<LanguageInput>>();
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
interface PendingWorkerRequest {
  language: CuratedLanguageId;
  resolve: (result: HighlightedCodeResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingWorkerRequests = new Map<number, PendingWorkerRequest>();

// Unwraps an ES module default export so plain JSON registrations survive `postMessage` cloning.
function unwrapModuleDefault<T>(moduleOrValue: T): T {
  if (
    moduleOrValue &&
    typeof moduleOrValue === "object" &&
    "default" in moduleOrValue
  ) {
    return (moduleOrValue as { default: T }).default;
  }
  return moduleOrValue;
}

// Loads dual light/dark theme JSON once on the main thread from the shared curated subset chunk.
function loadThemeRegistrations(): Promise<ThemeInput[]> {
  if (!cachedThemeRegistrations) {
    cachedThemeRegistrations = import("@/components/code-view/shikiSubset")
      .then(async ({ SHIKI_THEME_LOADERS }) => {
        const [light, dark] = await Promise.all([
          SHIKI_THEME_LOADERS["github-light"](),
          SHIKI_THEME_LOADERS["github-dark"](),
        ]);
        return [unwrapModuleDefault(light), unwrapModuleDefault(dark)];
      })
      .catch((error) => {
        cachedThemeRegistrations = null;
        throw error;
      });
  }
  return cachedThemeRegistrations;
}

// Loads one curated grammar JSON once on the main thread so worker highlighting shares `@pierre/diffs` chunks.
function loadLanguageRegistration(
  language: CuratedLanguageId,
): Promise<LanguageInput> {
  const cached = cachedLanguageRegistrations.get(language);
  if (cached) return cached;
  const task = import("@/components/code-view/shikiSubset")
    .then(async ({ bundledLanguages }) =>
      unwrapModuleDefault(await bundledLanguages[language]()),
    )
    .catch((error) => {
      cachedLanguageRegistrations.delete(language);
      throw error;
    });
  cachedLanguageRegistrations.set(language, task);
  return task;
}

// Clears the idle timer, terminates any live worker, and cancels pending highlight promises.
function terminateSharedWorker(): void {
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  workerThemesSent = false;
  workerLoadedLanguages.clear();
  for (const entry of pendingWorkerRequests.values()) {
    clearTimeout(entry.timer);
    entry.resolve(null);
  }
  pendingWorkerRequests.clear();
}

// Clears cached Shiki highlight results, fallback highlighter state, and any active worker.
export function clearCodeHighlightCache(): void {
  cacheEpoch += 1;
  highlightCache.clear();
  const previousPromise = fallbackHighlighterPromise;
  fallbackHighlighterPromise = null;
  fallbackLoadedLanguages.clear();
  fallbackPendingLoads.clear();
  terminateSharedWorker();
  void previousPromise?.then(
    (highlighter) => highlighter.dispose(),
    () => {},
  );
}

// Normalizes a code fence language identifier to a canonical lowercase name or "text".
export function normalizeCodeLanguage(raw?: string): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "text";
  return SHIKI_LANGUAGE_ALIASES[cleaned] ?? cleaned;
}

// Builds a collision-free cache key bound to resolved theme, canonical language, and full source string.
function buildHighlightCacheKey(
  themeMode: CodeThemeMode,
  language: string,
  code: string,
): string {
  return `${themeMode}\0${language}\0${code}`;
}

// Schedules worker termination after idle inactivity once all in-flight requests complete.
function scheduleWorkerIdleTeardown(): void {
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  if (pendingWorkerRequests.size > 0 || !sharedWorker) return;
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null;
    if (pendingWorkerRequests.size > 0 || !sharedWorker) return;
    sharedWorker.terminate();
    sharedWorker = null;
    workerThemesSent = false;
    workerLoadedLanguages.clear();
  }, WORKER_IDLE_TTL_MS);
}

// Resolves all pending worker calls with null and discards a crashed worker instance.
function resetCrashedWorker(): void {
  terminateSharedWorker();
}

// Lazily creates and returns the shared Shiki Web Worker when running in a browser/WebView.
function getSharedWorker(): Worker | null {
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    return null;
  }
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./shikiWorker.ts", import.meta.url), {
      type: "module",
    });
    sharedWorker.addEventListener(
      "message",
      (event: MessageEvent<ShikiWorkerResponse>) => {
        const { id, lines, themesReady, languageReady } = event.data;
        const entry = pendingWorkerRequests.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingWorkerRequests.delete(id);
        if (themesReady === false) {
          workerThemesSent = false;
        } else if (themesReady === true) {
          workerThemesSent = true;
        }
        if (languageReady === false) {
          workerLoadedLanguages.delete(entry.language);
        } else if (languageReady === true) {
          workerLoadedLanguages.add(entry.language);
        }
        entry.resolve(lines ? { lines } : null);
        scheduleWorkerIdleTeardown();
      },
    );
    sharedWorker.addEventListener("error", () => {
      resetCrashedWorker();
    });
    sharedWorker.addEventListener("messageerror", () => {
      resetCrashedWorker();
    });
  }
  return sharedWorker;
}

// Runs syntax highlighting inside the shared Web Worker with timeout and postMessage error safety.
async function highlightInWorker(
  worker: Worker,
  code: string,
  language: CuratedLanguageId,
  theme: CuratedThemeName,
): Promise<HighlightedCodeResult | null> {
  const needsThemes = !workerThemesSent;
  const needsLanguage = !workerLoadedLanguages.has(language);
  let themes: ThemeInput[] | undefined;
  let languageRegistration: LanguageInput | undefined;
  try {
    [themes, languageRegistration] = await Promise.all([
      needsThemes ? loadThemeRegistrations() : Promise.resolve(undefined),
      needsLanguage
        ? loadLanguageRegistration(language)
        : Promise.resolve(undefined),
    ]);
  } catch {
    return null;
  }
  if (worker !== sharedWorker) return null;

  const id = nextRequestId;
  nextRequestId += 1;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingWorkerRequests.delete(id)) return;
      resolve(null);
      scheduleWorkerIdleTeardown();
    }, WORKER_REQUEST_TIMEOUT_MS);
    pendingWorkerRequests.set(id, { language, resolve, timer });
    const sendThemes = !workerThemesSent && themes !== undefined;
    const sendLanguage =
      !workerLoadedLanguages.has(language) &&
      languageRegistration !== undefined;
    const request: ShikiWorkerRequest = {
      id,
      code,
      language,
      theme,
      ...(sendThemes ? { themes } : {}),
      ...(sendLanguage ? { languageRegistration } : {}),
    };
    try {
      worker.postMessage(request);
    } catch {
      clearTimeout(timer);
      pendingWorkerRequests.delete(id);
      resetCrashedWorker();
      resolve(null);
    }
  });
}

// Lazily initializes the headless fallback Shiki core instance via dynamic import so main-thread bundles stay Shiki-free.
function getFallbackHighlighter(): Promise<HighlighterCore> {
  if (!fallbackHighlighterPromise) {
    const epoch = cacheEpoch;
    fallbackHighlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("@/components/code-view/shikiSubset"),
    ])
      .then(
        ([
          { createHighlighterCore },
          { createJavaScriptRegexEngine },
          { SHIKI_THEME_LOADERS },
        ]) =>
          createHighlighterCore({
            themes: [
              SHIKI_THEME_LOADERS["github-light"](),
              SHIKI_THEME_LOADERS["github-dark"](),
            ],
            langs: [],
            engine: createJavaScriptRegexEngine(),
          }),
      )
      .catch((error) => {
        if (epoch === cacheEpoch) fallbackHighlighterPromise = null;
        throw error;
      });
  }
  return fallbackHighlighterPromise;
}

// Loads one curated grammar once on demand in the fallback highlighter.
async function ensureFallbackLanguage(
  highlighter: HighlighterCore,
  language: CuratedLanguageId,
  epoch: number,
): Promise<boolean> {
  if (fallbackLoadedLanguages.has(language)) return true;
  const { bundledLanguages } = await import(
    "@/components/code-view/shikiSubset"
  );
  if (epoch !== cacheEpoch) return false;
  const loader = bundledLanguages[language];

  const inflight = fallbackPendingLoads.get(language);
  if (inflight) return inflight;

  const task = highlighter
    .loadLanguage(loader())
    .then(() => {
      if (epoch === cacheEpoch) {
        fallbackLoadedLanguages.add(language);
        fallbackPendingLoads.delete(language);
      }
      return epoch === cacheEpoch;
    })
    .catch(() => {
      if (epoch === cacheEpoch) fallbackPendingLoads.delete(language);
      return false;
    });
  fallbackPendingLoads.set(language, task);
  return task;
}

// Looks up a synchronously cached highlight result for the given code, language, and theme mode.
export function getCachedCodeTokens(
  code: string,
  rawLanguage: string,
  themeMode: CodeThemeMode,
): HighlightedCodeResult | null {
  const language = normalizeCodeLanguage(rawLanguage);
  if (language === "text") return null;
  const cacheKey = buildHighlightCacheKey(themeMode, language, code);
  return highlightCache.get(cacheKey) ?? null;
}

// Highlights code using Pamu's curated Shiki subset (in a Web Worker when available) and caches tokens.
export async function highlightCodeToTokens(
  code: string,
  rawLanguage: string,
  themeMode: CodeThemeMode,
): Promise<HighlightedCodeResult | null> {
  const language = normalizeCodeLanguage(rawLanguage);
  if (language === "text" || !isCuratedLanguageId(language)) {
    return null;
  }

  const cacheKey = buildHighlightCacheKey(themeMode, language, code);
  const cached = highlightCache.get(cacheKey);
  if (cached) return cached;

  const theme = SHIKI_THEMES[themeMode];
  const epoch = cacheEpoch;
  const worker = getSharedWorker();
  let result: HighlightedCodeResult | null = null;
  if (worker) {
    result = await highlightInWorker(worker, code, language, theme);
  } else if (!import.meta.env?.PROD) {
    const highlighter = await getFallbackHighlighter();
    if (epoch !== cacheEpoch) return null;
    const ready = await ensureFallbackLanguage(highlighter, language, epoch);
    if (!ready || epoch !== cacheEpoch) return null;
    const tokensResult = highlighter.codeToTokens(code, {
      lang: language,
      theme,
    });
    result = {
      lines: tokensResult.tokens.map((line, index) => ({
        lineNumber: index + 1,
        tokens: line.map((token) => ({
          offset: token.offset,
          content: token.content,
          color: token.color,
          fontStyle: token.fontStyle,
        })),
      })),
    };
  }

  if (result && epoch === cacheEpoch) {
    highlightCache.set(cacheKey, result);
  }
  return result;
}
