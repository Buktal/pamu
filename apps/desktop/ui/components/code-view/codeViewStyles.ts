/**
 * Shadow-DOM stylesheet injected into `@pierre/diffs` `<CodeView>` via `unsafeCSS`.
 * References exclusively Pamu's semantic CSS custom properties from `App.css` with zero raw color literals.
 */

export const CODE_VIEW_UNSAFE_CSS = `
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--ui-font-family) !important;
  --diffs-font-family: var(--code-font-family) !important;
  --diffs-font-size: var(--code-font-size) !important;
  --diffs-line-height: var(--code-line-height) !important;
  --diffs-bg: var(--code-background) !important;
  --diffs-light-bg: var(--code-background) !important;
  --diffs-dark-bg: var(--code-background) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;
  --diffs-bg-context-override: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--code-background) 94%, var(--code-foreground));
  --diffs-bg-separator-override: color-mix(in srgb, var(--code-background) 95%, var(--code-foreground));
  --diffs-bg-buffer-override: color-mix(in srgb, var(--code-background) 92%, var(--code-foreground));
  --diffs-bg-addition-override: var(--code-diff-addition);
  --diffs-bg-addition-number-override: color-mix(in srgb, var(--code-diff-addition) 85%, var(--code-background));
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--code-diff-addition) 90%, var(--code-foreground));
  --diffs-bg-deletion-override: var(--code-diff-deletion);
  --diffs-bg-deletion-number-override: color-mix(in srgb, var(--code-diff-deletion) 85%, var(--code-background));
  --diffs-bg-deletion-hover-override: color-mix(in srgb, var(--code-diff-deletion) 90%, var(--code-foreground));
  background-color: var(--diffs-bg) !important;
  color: var(--code-foreground) !important;
}

:host {
  --diffs-bg-search-match-override: var(--code-search-match);
  --diffs-bg-search-match-current-override: var(--code-search-match-active);
  --diffs-fg-search-match-current-override: var(--code-search-match-active-fg);
  --diffs-fg-search-match-override: currentColor;
}

[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}

[data-file-info] {
  background-color: var(--code-background) !important;
  border-block-color: transparent !important;
  color: var(--code-foreground) !important;
}

[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  background-color: var(--code-background) !important;
  border-bottom: 1px solid var(--code-border) !important;
  align-items: center !important;
  font-family: var(--ui-font-family) !important;
  font-size: var(--code-header-font-size) !important;
  line-height: 1.25 !important;
  height: auto !important;
  min-height: max(32px, calc(var(--code-header-font-size) * 2.2)) !important;
  padding-block: 6px !important;
  padding-inline: 10px 12px !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  height: auto !important;
  min-height: max(24px, calc(var(--code-separator-font-size) * 1.9)) !important;
  padding-block: 4px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: color-mix(in srgb, var(--code-background) 96%, var(--code-foreground));
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: var(--muted-foreground) !important;
  font-family: var(--ui-font-family) !important;
  font-size: var(--code-separator-font-size) !important;
  text-decoration: none !important;
}

[data-utility-button] {
  background-color: var(--primary) !important;
  color: var(--primary-foreground) !important;
  border: 1px solid var(--primary) !important;
  border-radius: 4px !important;
  transition: background-color 120ms ease, opacity 120ms ease !important;
}

[data-utility-button]:hover {
  background-color: var(--primary-hover) !important;
}

[data-utility-button]:focus-visible {
  outline: 2px solid var(--ring) !important;
  outline-offset: 1px !important;
}

[data-selected-line] {
  --diffs-selection-color-override: var(--primary-surface);
  --diffs-selection-number-color-override: var(--primary-surface);
  --diffs-selection-border-color-override: var(--primary);
}

@media (prefers-reduced-motion: reduce) {
  [data-diff],
  [data-file] {
    transition: none;
  }
}
`;
