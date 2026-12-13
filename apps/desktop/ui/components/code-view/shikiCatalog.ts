/**
 * Pure static catalog of curated Shiki language IDs, aliases, and shared light/dark theme names.
 * Contains zero runtime imports from `shiki` or `@shikijs/*` so main-thread modules can validate
 * languages and resolve theme names without pulling Shiki core or grammars into the entry bundle.
 */

export type CuratedThemeName = "github-light" | "github-dark";

/** Shared Light/Dark syntax theme names used across both Markdown blocks and `@pierre/diffs` CodeView. */
export const SHARED_CODE_THEMES = {
  light: "github-light",
  dark: "github-dark",
} as const satisfies Record<"light" | "dark", CuratedThemeName>;

/** Single source of truth for curated mainstream language IDs enforced at compile time by `shikiSubset.ts`. */
export const CURATED_SHIKI_LANGUAGE_IDS = [
  "astro",
  "bash",
  "c",
  "cmake",
  "cpp",
  "csharp",
  "css",
  "diff",
  "dockerfile",
  "go",
  "graphql",
  "html",
  "ini",
  "java",
  "javascript",
  "json",
  "jsonc",
  "jsx",
  "kotlin",
  "lua",
  "make",
  "markdown",
  "mermaid",
  "nix",
  "php",
  "powershell",
  "proto",
  "python",
  "ruby",
  "rust",
  "scss",
  "sql",
  "svelte",
  "swift",
  "toml",
  "tsx",
  "typescript",
  "vue",
  "xml",
  "yaml",
  "zig",
] as const;

export type CuratedLanguageId = (typeof CURATED_SHIKI_LANGUAGE_IDS)[number];

/** Canonical curated mainstream language identifiers supported by Pamu's Shiki workers. */
export const CURATED_SHIKI_LANGUAGES: ReadonlySet<string> = new Set(
  CURATED_SHIKI_LANGUAGE_IDS,
);

// Type guard narrowing an arbitrary language token to a compile-time curated Shiki language ID.
export function isCuratedLanguageId(
  language: string,
): language is CuratedLanguageId {
  return CURATED_SHIKI_LANGUAGES.has(language);
}

/** Common fence/extension aliases mapped onto canonical IDs in `CURATED_SHIKI_LANGUAGES` or `"text"`. */
export const SHIKI_LANGUAGE_ALIASES: Readonly<
  Record<string, CuratedLanguageId | "text">
> = {
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  docker: "dockerfile",
  gfm: "markdown",
  golang: "go",
  gql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "html",
  js: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  makefile: "make",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  patch: "diff",
  plain: "text",
  plaintext: "text",
  properties: "ini",
  protobuf: "proto",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  svg: "xml",
  ts: "typescript",
  txt: "text",
  yml: "yaml",
  zsh: "bash",
};
