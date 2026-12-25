/**
 * Dedicated lightweight Web Worker running `shiki/core` with the pure-JS regex engine.
 * Grammar and theme JSON registrations are loaded lazily on the main thread from the shared
 * curated subset chunk and structured-cloned on first use so the worker never emits duplicate chunks.
 */
import {
  createHighlighterCore,
  type HighlighterCore,
  type LanguageInput,
  type ThemeInput,
} from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import type {
  CuratedLanguageId,
  CuratedThemeName,
} from "@/components/code-view/shikiCatalog";

export interface ShikiWorkerRequest {
  id: number;
  code: string;
  language: CuratedLanguageId;
  theme: CuratedThemeName;
  themes?: ThemeInput[];
  languageRegistration?: LanguageInput;
}

export interface ShikiWorkerResponse {
  id: number;
  themesReady?: boolean;
  languageReady?: boolean;
  lines: Array<{
    lineNumber: number;
    tokens: Array<{
      offset: number;
      content: string;
      color?: string;
      fontStyle?: number;
    }>;
  }> | null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguages = new Set<string>();
const pendingLanguages = new Map<string, Promise<boolean>>();

// Lazily initializes one Shiki core instance inside this worker from caller-supplied theme JSON.
function getWorkerHighlighter(
  themes?: ThemeInput[],
): Promise<HighlighterCore> | null {
  if (!highlighterPromise) {
    if (!themes || themes.length === 0) {
      return null;
    }
    highlighterPromise = createHighlighterCore({
      themes,
      langs: [],
      engine: createJavaScriptRegexEngine(),
    }).catch((error) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

// Loads a single caller-supplied curated grammar registration once inside the worker.
async function ensureWorkerLanguage(
  highlighter: HighlighterCore,
  language: string,
  languageRegistration?: LanguageInput,
): Promise<boolean> {
  if (loadedLanguages.has(language)) return true;

  const inflight = pendingLanguages.get(language);
  if (inflight) return inflight;
  if (!languageRegistration) return false;

  const task = highlighter
    .loadLanguage(languageRegistration)
    .then(() => {
      loadedLanguages.add(language);
      pendingLanguages.delete(language);
      return true;
    })
    .catch(() => {
      pendingLanguages.delete(language);
      return false;
    });
  pendingLanguages.set(language, task);
  return task;
}

self.addEventListener(
  "message",
  async (event: MessageEvent<ShikiWorkerRequest>) => {
    const { id, code, language, theme, themes, languageRegistration } =
      event.data;
    try {
      const pendingHighlighter = getWorkerHighlighter(themes);
      if (!pendingHighlighter) {
        self.postMessage({
          id,
          themesReady: false,
          languageReady: false,
          lines: null,
        } satisfies ShikiWorkerResponse);
        return;
      }
      const highlighter = await pendingHighlighter;
      const ready = await ensureWorkerLanguage(
        highlighter,
        language,
        languageRegistration,
      );
      if (!ready) {
        self.postMessage({
          id,
          themesReady: true,
          languageReady: false,
          lines: null,
        } satisfies ShikiWorkerResponse);
        return;
      }
      const tokensResult = highlighter.codeToTokens(code, {
        lang: language,
        theme,
      });
      const lines = tokensResult.tokens.map((line, index) => ({
        lineNumber: index + 1,
        tokens: line.map((token) => ({
          offset: token.offset,
          content: token.content,
          color: token.color,
          fontStyle: token.fontStyle,
        })),
      }));
      self.postMessage({
        id,
        themesReady: true,
        languageReady: true,
        lines,
      } satisfies ShikiWorkerResponse);
    } catch {
      self.postMessage({
        id,
        themesReady: highlighterPromise !== null,
        languageReady: loadedLanguages.has(language),
        lines: null,
      } satisfies ShikiWorkerResponse);
    }
  },
);
