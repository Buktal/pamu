/**
 * Singleton lazy-loading Shiki 4 syntax highlighter with dual light/dark themes and a bounded LRU token cache.
 * Produces structured token lines for safe React rendering without dangerouslySetInnerHTML.
 */
import {
  type BundledLanguage,
  bundledLanguages,
  bundledLanguagesInfo,
  createHighlighter,
  type Highlighter,
} from "shiki";
import { setBoundedMapEntry } from "@/lib/utils";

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

const SHIKI_THEMES: Record<CodeThemeMode, "github-light" | "github-dark"> = {
  light: "github-light",
  dark: "github-dark",
};

// Pamu-specific aliases not covered by Shiki's bundledLanguagesInfo plus canonical shell/plain-text display overrides.
const EXTRA_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  bash: "bash",
  gfm: "markdown",
  golang: "go",
  htm: "html",
  plaintext: "text",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  txt: "text",
  zsh: "bash",
};

// Builds the standard alias lookup from Shiki's bundledLanguagesInfo and overlays Pamu-specific aliases.
function buildLanguageAliasMap(): Readonly<Record<string, string>> {
  const aliases: Record<string, string> = {};
  for (const info of bundledLanguagesInfo) {
    if (!info.aliases) continue;
    for (const alias of info.aliases) {
      aliases[alias.toLowerCase()] = info.id;
    }
  }
  return Object.assign(aliases, EXTRA_LANGUAGE_ALIASES);
}

const LANGUAGE_ALIASES = buildLanguageAliasMap();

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
let highlighterPromise: Promise<Highlighter> | null = null;
const loadedLanguages = new Set<string>();
const pendingLanguageLoads = new Map<string, Promise<boolean>>();

// Normalizes a code fence language identifier to a canonical lowercase name or "text".
export function normalizeCodeLanguage(raw?: string): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "text";
  return LANGUAGE_ALIASES[cleaned] ?? cleaned;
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

// Lazily creates and shares one Shiki 4 highlighter instance preconfigured with light and dark themes.
function getSharedHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: [SHIKI_THEMES.light, SHIKI_THEMES.dark],
      langs: [],
    }).catch((error) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

// Loads a bundled Shiki grammar once on demand, returning false when the language is unsupported.
async function ensureLanguageLoaded(
  highlighter: Highlighter,
  language: string,
): Promise<boolean> {
  if (language === "text") return false;
  if (loadedLanguages.has(language)) return true;
  if (!(language in bundledLanguages)) return false;

  const inflight = pendingLanguageLoads.get(language);
  if (inflight) return inflight;

  const task = highlighter
    .loadLanguage(language as BundledLanguage)
    .then(() => {
      loadedLanguages.add(language);
      pendingLanguageLoads.delete(language);
      return true;
    })
    .catch(() => {
      pendingLanguageLoads.delete(language);
      return false;
    });
  pendingLanguageLoads.set(language, task);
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

// Highlights code using Shiki 4 for the active theme mode and caches structured token lines.
export async function highlightCodeToTokens(
  code: string,
  rawLanguage: string,
  themeMode: CodeThemeMode,
): Promise<HighlightedCodeResult | null> {
  const language = normalizeCodeLanguage(rawLanguage);
  if (language === "text") return null;

  const cacheKey = `${themeMode}:${language}:${hashCodeString(code)}`;
  const cached = highlightCache.get(cacheKey);
  if (cached) return cached;

  const highlighter = await getSharedHighlighter();
  const ready = await ensureLanguageLoaded(highlighter, language);
  if (!ready) return null;

  const tokensResult = highlighter.codeToTokens(code, {
    lang: language as BundledLanguage,
    theme: SHIKI_THEMES[themeMode],
  });
  const result: HighlightedCodeResult = {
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
  highlightCache.set(cacheKey, result);
  return result;
}
