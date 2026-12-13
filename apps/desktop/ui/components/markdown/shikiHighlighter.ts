/**
 * Worker-backed lazy Shiki syntax highlighter using Pamu's curated mainstream language subset
 * and dual light/dark themes with a bounded 200-entry LRU token cache.
 * Runs in a dedicated Web Worker in browser/Tauri environments and dynamically imports `shiki/core`
 * only in headless runtimes without `Worker` so Shiki never enters the main-thread entry bundle.
 */
import type { HighlighterCore } from "shiki/core";
import {
  type CuratedLanguageId,
  type CuratedThemeName,
  isCuratedLanguageId,
  SHARED_CODE_THEMES,
  SHIKI_LANGUAGE_ALIASES,
} from "@/components/code-view/shikiCatalog";
import { setBoundedMapEntry } from "@/lib/utils";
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

/**
 * Bounded LRU cache holding tokenized Shiki highlight results so long conversation sessions
 * cannot grow renderer memory unboundedly.
 */
export class ShikiHighlightCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, HighlightedCodeResult>();

  // Creates a bounded Shiki highlight cache retaining at most maxEntries results.
  constructor(maxEntries = MAX_SHIKI_CACHE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  // Returns the number of cached highlight results currently retained.
  get size(): number {
    return this.entries.size;
  }

  // Retrieves a cached result and promotes its key to most-recently-used order.
  get(key: string): HighlightedCodeResult | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  // Inserts or refreshes a cached result while evicting the oldest entry if the cap is exceeded.
  set(key: string, value: HighlightedCodeResult): void {
    setBoundedMapEntry(this.entries, key, value, this.maxEntries);
  }
}

const highlightCache = new ShikiHighlightCache(MAX_SHIKI_CACHE_ENTRIES);

// Fallback local Shiki core instance used solely when Web Workers are unavailable (e.g. Bun tests).
let fallbackHighlighterPromise: Promise<HighlighterCore> | null = null;
const fallbackLoadedLanguages = new Set<string>();
const fallbackPendingLoads = new Map<string, Promise<boolean>>();

// Shared idle-terminated Web Worker client for browser/Tauri highlighting off the main thread.
let sharedWorker: Worker | null = null;
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
interface PendingWorkerRequest {
  resolve: (result: HighlightedCodeResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingWorkerRequests = new Map<number, PendingWorkerRequest>();

// Normalizes a code fence language identifier to a canonical lowercase name or "text".
export function normalizeCodeLanguage(raw?: string): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "text";
  return SHIKI_LANGUAGE_ALIASES[cleaned] ?? cleaned;
}

// Computes a fast deterministic 32-bit FNV-1a cache fingerprint for a code string.
function hashCodeString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${hash >>> 0}`;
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
  }, WORKER_IDLE_TTL_MS);
}

// Resolves all pending worker calls with null and discards a crashed worker instance.
function resetCrashedWorker(): void {
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  for (const entry of pendingWorkerRequests.values()) {
    clearTimeout(entry.timer);
    entry.resolve(null);
  }
  pendingWorkerRequests.clear();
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
        const { id, lines } = event.data;
        const entry = pendingWorkerRequests.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingWorkerRequests.delete(id);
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
function highlightInWorker(
  worker: Worker,
  code: string,
  language: CuratedLanguageId,
  theme: CuratedThemeName,
): Promise<HighlightedCodeResult | null> {
  const id = nextRequestId;
  nextRequestId += 1;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingWorkerRequests.delete(id)) return;
      resolve(null);
      scheduleWorkerIdleTeardown();
    }, WORKER_REQUEST_TIMEOUT_MS);
    pendingWorkerRequests.set(id, { resolve, timer });
    const request: ShikiWorkerRequest = { id, code, language, theme };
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
        fallbackHighlighterPromise = null;
        throw error;
      });
  }
  return fallbackHighlighterPromise;
}

// Loads one curated grammar once on demand in the fallback highlighter.
async function ensureFallbackLanguage(
  highlighter: HighlighterCore,
  language: CuratedLanguageId,
): Promise<boolean> {
  if (fallbackLoadedLanguages.has(language)) return true;
  const { bundledLanguages } = await import(
    "@/components/code-view/shikiSubset"
  );
  const loader = bundledLanguages[language];

  const inflight = fallbackPendingLoads.get(language);
  if (inflight) return inflight;

  const task = highlighter
    .loadLanguage(loader())
    .then(() => {
      fallbackLoadedLanguages.add(language);
      fallbackPendingLoads.delete(language);
      return true;
    })
    .catch(() => {
      fallbackPendingLoads.delete(language);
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
  const cacheKey = `${themeMode}:${language}:${hashCodeString(code)}`;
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

  const cacheKey = `${themeMode}:${language}:${hashCodeString(code)}`;
  const cached = highlightCache.get(cacheKey);
  if (cached) return cached;

  const theme = SHIKI_THEMES[themeMode];
  const worker = getSharedWorker();
  let result: HighlightedCodeResult | null = null;
  if (worker) {
    result = await highlightInWorker(worker, code, language, theme);
  } else if (!import.meta.env?.PROD) {
    const highlighter = await getFallbackHighlighter();
    const ready = await ensureFallbackLanguage(highlighter, language);
    if (!ready) return null;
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

  if (result) {
    highlightCache.set(cacheKey, result);
  }
  return result;
}
