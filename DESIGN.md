# Pamu Design System

Scope: `apps/desktop/ui/`. Numeric theme values live solely in [App.css](apps/desktop/ui/App.css).

## Hard Constraints

First four rules (semantic tokens, type scale, single token source, and zero raw `<button>` elements) are statically enforced by `bun run check:design`:

1. **Semantic tokens only.** Style surfaces, text, borders, and states exclusively via [App.css](apps/desktop/ui/App.css) tokens (Tailwind utilities in TSX; `var(--*)` only in CSS/inline style objects). Use semantic translucent tokens (`--surface`, `--surface-hover`, `--selected`, `--muted`, `--*-surface`) or semantic opacity modifiers (`bg-primary/10`, `border-border/50`). Reject raw color literals (`#...`, `rgb()`, `oklch()`, `hsl()`), Tailwind palette classes (`bg-blue-500`), and raw `white`/`black` utilities (`bg-white/10`, `bg-black/50`).
2. **Native Tailwind type scale bound to `--ui-font-size`.** Use exclusively `text-{xs,sm,base,lg,xl}` (mapped to `calc(var(--ui-font-size) ...)` in [App.css](apps/desktop/ui/App.css)). Reject `text-2xl`–`text-9xl`, arbitrary `text-[...]`, and retired `text-ui-*`.
3. **Single token source.** Declare custom CSS variables exclusively in [App.css](apps/desktop/ui/App.css).
4. **Zero raw `<button>` elements.** Never write raw HTML `<button>` tags in hand-written `apps/desktop/ui/` code (outside CLI-owned `components/ui/`). Use `Button` for action CTAs and `Pressable` for unstyled interactive rows, cards, disclosures, and Base UI triggers — both exported from [Button.tsx](apps/desktop/ui/components/Button.tsx).
5. **Class merging & variants.** Use the `cn` package directly in hand-written UI (`import { cn } from "cn"`; zero custom `clsx`/`tailwind-merge` wrapper; [utils.ts](apps/desktop/ui/lib/utils.ts) only re-exports `cn` for `shadcn` CLI aliases); define variants with `class-variance-authority`.
6. **CLI-owned primitives & zero hand-rolled widgets.** Manage `apps/desktop/ui/components/ui/` exclusively via `bunx shadcn` (`base-nova`); place custom wrappers in `apps/desktop/ui/components/`. Before building any interactive widget, tabs, dialog, toast, popover, table, or chart, adopt the matching `shadcn` / `@base-ui/react` / `recharts` primitive — never hand-roll custom markup or `<svg>` substitutes.

## Themes & Color Tokens

- Aesthetic: calm, dense, neutral desktop-first AI workbench across `light` / `dark` / `system` modes (`.dark` class on root).
- Pair every `*-surface` fill with its matching `*-surface-foreground`.
- Reserve chromatic runtime tokens (`info`, `success`, `warning`, `destructive`) strictly for real states, never decoration. Use `--chart-1..5` for chart series, `text-git-*` for Git statuses, and `bg-diff-*` for diff lines.
- Establish hierarchy via typography and neutral surface layering before adding borders or color.

| Role                   | Tokens                                                                                                                                                                                                     | Use                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Shell & sidebar        | `--sidebar`, `--sidebar-foreground`, `--sidebar-accent*`                                                                                                                                                   | Window frame, full-height left rail                                                                      |
| Canvas & containers    | `--background`/`--foreground`, `--panel`, `--composer-tray`, `--card*`, `--popover*`                                                                                                                       | Primary stage, docked panels/settings cards, Home composer outer tray, elevated cards, floating overlays |
| Inputs & neutral fills | `--input`, `--input-border`, `--surface`, `--surface-hover`, `--selected`, `--muted`, `--accent*`                                                                                                          | Editable fields, pills, starter chips, hover/active rows                                                 |
| Text & borders         | `--foreground` → `--muted-foreground` → `--subtle-foreground`; `--border`, `--border-subtle`, `--border-hover`, `--ring`                                                                                   | Text contrast hierarchy, hairline frames/dividers, focus rings                                           |
| Utility overlays       | `--watermark`, `--overlay-scrim`, `--drop-overlay`, `--canvas-dot`                                                                                                                                         | Home watermark, modal scrim, drop overlay, canvas dots                                                   |
| Actions                | `--primary{,-hover,-foreground,-surface,-surface-foreground}`, `--secondary*`                                                                                                                              | Monochrome primary CTAs (Send, Stop) and neutral secondary actions                                       |
| Runtime states         | `--{info,success,warning,destructive}` (`*-surface`, `*-surface-foreground`, `--destructive-{hover,foreground}`)                                                                                           | Runtime, permission, validation, failure states                                                          |
| Data & dev chrome      | `--chart-1..5`, `--message-user*`, `--diff-{added,removed}{,-foreground}`, `--git-{added,modified,deleted}`, `--provider-accent-*`, `--find-highlight{,-active}`, `--markdown-inline-code`, `--terminal-*` | Charts, user bubbles, diffs, Git statuses, instance dots, search highlights, code/terminal chrome        |

## Typography

- **Families**: `font-sans` (UI), `font-mono tabular-nums` (code, paths, commands, shortcuts, versions, timestamps), `font-serif` (brand marks only).
- **Scaling**: scale UI typography solely via `--ui-font-size`; keep root `html` font size untouched so `rem` spacing, radii, and icons stay fixed.
- **Weights & code bodies**: `font-medium` (labels/headings), `font-semibold` (page/section titles); `.pamu-code-body` / `.pamu-terminal-body` for code, diff, and terminal bodies.

| Utility     | Roles                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| `text-xl`   | Home greeting, Settings H1, dialog titles                                 |
| `text-lg`   | Card/section headings, Markdown H2                                        |
| `text-base` | Conversation messages, composer textarea, Markdown body, standard labels  |
| `text-sm`   | Sidebar rows, buttons, inputs, menu items, descriptions, badges, metadata |
| `text-xs`   | Sidebar eyebrows, shortcut hints, compact timestamps, inline micro-labels |

## Spacing, Sizing, Radius & Motion

- **4px rhythm**: `4px` (icon/text gap), `8px` (compact padding, inline gaps), `12px` (list/menu rows), `16px` (cards, panels), `20px–24px` (dialog interiors, major sections).
- **Flex resilience**: `min-w-0` on shrinking/truncating flex children; `min-h-0` on nested scrollable/split containers.
- **Icons & controls**: icons `size-3`, `size-3.5`, `size-4` (default), `size-5`; align control heights to `Button` (`xs: h-6`, `sm: h-7`, `default: h-8`, `lg: h-9`, square `icon-*`). Use `w-full` + `max-w-*` for content; fixed widths only for sidebars, menus, popovers, dialogs.
- **Radius** (step inward per visible rounded container: `rounded-xl` → `rounded-lg` → `rounded-md` → `rounded-sm`; non-rounded wrappers add zero levels):
  - Standard sheets, cards, panels, standalone popovers, split panes: `rounded-xl`.
  - Approved `rounded-2xl`: dialog shells (inner restarts at `rounded-xl`), composer shells, user bubbles, docked approval/recovery cards.
  - Menus: `rounded-lg` shell, `rounded-md` rows. Standalone popovers: `rounded-xl` shell, `rounded-lg` rows.
  - `rounded-full`: pills, circular Send/Stop buttons, status dots only.
  - Controls by nearest rounded parent: none/`rounded-xl`+ → `rounded-lg`; `rounded-lg` → `rounded-md`; `rounded-md`/`rounded-sm` → `rounded-sm`.
- **Elevation & motion**: contrast and hairline borders first (`shadow-composer-soft` for composer shells, light shadow for floating overlays). Hover changes color only (fixed geometry). Transitions `120ms–200ms` on `opacity`/`transform`; honor `prefers-reduced-motion: reduce` (including JS animations).

## Component Composition

- **Base UI (`base-nova`)**: use `render` props on triggers (never `asChild`); pass array values to `ToggleGroup`.
- **Shared wrappers first**: import from `apps/desktop/ui/components/` (`Button`, `Overlays`, `FormField`, `ConfirmDialog`, `EmptyState`, `ClosableTabs`, `StatusAlert`, `StatusBadge`, `SegmentedControl`, `ToggleSwitch`, `AppToaster`) before raw `components/ui/`.
- **Buttons & pressables**: always import `Button` (for CTAs/action buttons) or `Pressable` (for interactive rows, cards, disclosures, and custom Base UI triggers) from [Button.tsx](apps/desktop/ui/components/Button.tsx); never write raw `<button>` tags; keep icon-only buttons square; one primary CTA per action group.
- **Inputs, overlays & feedback**: inputs use `bg-input border-input-border` + `--ring` focus (destructive solely for validation errors); compact overlay rows use `bg-surface-hover` + trailing checkmark/indicator; transient notices route through `appToast` (`@base-ui/react/toast`).
- **Charts & dev surfaces**: lazy-load `recharts` via `shadcn` `ChartContainer` (`components/ui/chart.tsx`); user bubbles right-aligned `bg-message-user`; assistant prose directly on `bg-background`; `.pamu-shimmer-text` for active turns; monospace bordered cards for code, tables, and tool output.

## App Shell & Views

- **Shell frame**: left sidebar (`w-64`, `Mod+B`) on `bg-sidebar`; workspace and side panes sit side-by-side inside `p-1.5` as `rounded-xl border border-border-subtle bg-background` sheets.
- **Top strip (`h-11`)**: single bar with `data-tauri-drag-region` center gap and inline active thread title/stream indicator. Left (minimal on Home/Settings): brand, sidebar toggle, `+` only when collapsed. Right: workspace/branch pill + Search (`Mod+F`) in Thread, conditional update pill, Help, sidebar toggle (when open), terminal toggle (`Mod+J`), side-pane toggle, Win/Linux window controls (`−`, `□`, `×`, delegated to rightmost open pane).
- **macOS titlebar**: `TitleBarStyle::Overlay` + `hiddenTitle`, top-left traffic-light inset, minimal native menu (`Quit`, `Close Window`, `Edit`, `View`).
- **Sidebar**: Workspace mode = brand header, New Task (`Ctrl+N`/`⌘N`), divider, expandable search/folder controls, workspace/thread tree with live status dots & right-aligned timestamps, bottom strip (theme toggle + Settings). Settings mode = navigation rail (`←` back, recessed search, grouped categories with `bg-selected`).
- **Home**: centered time-of-day greeting over `--watermark`, double-layered composer (`bg-composer-tray` + `bg-card`), one horizontal row of `h-8` starter pills.
- **Thread**: `rounded-2xl border border-border bg-panel shadow-composer-soft` composer with monochrome Send/Stop (`size-7 rounded-full bg-primary text-primary-foreground`); dock `rounded-2xl` approval/question/recovery cards and status pills centered at `max-w-3xl` directly above.
- **Settings**: `text-xl` page title, optional section headings, grouped `rounded-xl border border-border-subtle bg-panel` cards with `divide-y divide-border-subtle` rows.

## A11y, IME, i18n & Gate

- **Shortcuts & CJK IME**: register global shortcuts in [shortcuts.ts](apps/desktop/ui/lib/shortcuts.ts); yield on `event.isComposing || event.keyCode === 229`.
- **Contrast & i18n**: `>= 4.5:1` contrast across both themes; `zh` + `en` via `i18next` with `~1.3×` text-expansion headroom.
- **Gate**: pass `bun run check:fast` and `bun run build`; verify Light/Dark at `1120×740` and `800×560` with keyboard nav and CJK IME.
