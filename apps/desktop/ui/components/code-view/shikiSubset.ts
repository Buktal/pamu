/**
 * Curated mainstream Shiki language and dual-theme loader subset shared across `@pierre/diffs`
 * (via Vite `shiki/langs` alias) and Markdown code highlighting workers (ADR 0004).
 * Prevents bundling 150+ exotic grammars into the desktop binary while preserving on-demand loading.
 */
import type { LanguageInput, ThemeInput } from "shiki/core";
import {
  type CuratedLanguageId,
  type CuratedThemeName,
  SHIKI_LANGUAGE_ALIASES,
} from "./shikiCatalog";

export {
  type CuratedLanguageId,
  type CuratedThemeName,
  SHIKI_LANGUAGE_ALIASES,
};

/** Curated mainstream programming and configuration grammars loaded lazily on demand. */
export const bundledLanguages: Readonly<
  Record<CuratedLanguageId, () => LanguageInput>
> = {
  astro: () => import("@shikijs/langs/astro"),
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cmake: () => import("@shikijs/langs/cmake"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  diff: () => import("@shikijs/langs/diff"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  go: () => import("@shikijs/langs/go"),
  graphql: () => import("@shikijs/langs/graphql"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  lua: () => import("@shikijs/langs/lua"),
  make: () => import("@shikijs/langs/make"),
  markdown: () => import("@shikijs/langs/markdown"),
  mermaid: () => import("@shikijs/langs/mermaid"),
  nix: () => import("@shikijs/langs/nix"),
  php: () => import("@shikijs/langs/php"),
  powershell: () => import("@shikijs/langs/powershell"),
  proto: () => import("@shikijs/langs/proto"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  scss: () => import("@shikijs/langs/scss"),
  sql: () => import("@shikijs/langs/sql"),
  svelte: () => import("@shikijs/langs/svelte"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  vue: () => import("@shikijs/langs/vue"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
  zig: () => import("@shikijs/langs/zig"),
};

/** Dual light/dark theme loaders bundled exclusively for Markdown and CodeView highlighters. */
export const SHIKI_THEME_LOADERS: Readonly<
  Record<CuratedThemeName, () => ThemeInput>
> = {
  "github-light": () => import("@shikijs/themes/github-light"),
  "github-dark": () => import("@shikijs/themes/github-dark"),
};

/** Alias-compatible Shiki theme map exposing strictly Pamu's dual light/dark themes. */
export const bundledThemes = SHIKI_THEME_LOADERS;
