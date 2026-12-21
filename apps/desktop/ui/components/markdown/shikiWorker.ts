/**
 * Dedicated lightweight Web Worker running `shiki/core` with the pure-JS regex engine
 * and Pamu's curated language/theme subset so Markdown syntax highlighting never blocks the UI thread.
 */
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import {
  type CuratedLanguageId,
  type CuratedThemeName,
  isCuratedLanguageId,
} from "@/components/code-view/shikiCatalog";
import {
  bundledLanguages,
  SHIKI_THEME_LOADERS,
} from "@/components/code-view/shikiSubset";

export interface ShikiWorkerRequest {
  id: number;
  code: string;
  language: CuratedLanguageId;
  theme: CuratedThemeName;
}

export interface ShikiWorkerResponse {
  id: number;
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

// Lazily initializes one Shiki core instance inside this worker with Pamu's dual light/dark themes.
function getWorkerHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [
        SHIKI_THEME_LOADERS["github-light"](),
        SHIKI_THEME_LOADERS["github-dark"](),
      ],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    }).catch((error) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

// Loads a single curated grammar on demand inside the worker, returning false when unsupported.
async function ensureWorkerLanguage(
  highlighter: HighlighterCore,
  language: string,
): Promise<boolean> {
  if (loadedLanguages.has(language)) return true;
  if (!isCuratedLanguageId(language)) return false;
  const loader = bundledLanguages[language];

  const inflight = pendingLanguages.get(language);
  if (inflight) return inflight;

  const task = highlighter
    .loadLanguage(loader())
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
    const { id, code, language, theme } = event.data;
    try {
      const highlighter = await getWorkerHighlighter();
      const ready = await ensureWorkerLanguage(highlighter, language);
      if (!ready) {
        self.postMessage({ id, lines: null } satisfies ShikiWorkerResponse);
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
      self.postMessage({ id, lines } satisfies ShikiWorkerResponse);
    } catch {
      self.postMessage({ id, lines: null } satisfies ShikiWorkerResponse);
    }
  },
);
