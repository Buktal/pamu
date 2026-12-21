# Pamu Design System

Scope: `apps/desktop/ui/`. Numeric theme values and custom CSS variables live solely in [App.css](apps/desktop/ui/App.css); pure motion keyframes and animation utility classes live in [motion.css](apps/desktop/ui/motion.css) with zero custom CSS variable declarations.

## Hard Constraints

First five rules (semantic tokens, type scale, single token source, zero raw `<button>` elements, and zero press-shift transforms on hand-written buttons) are statically enforced by the design static gate (`bun run check:design`, migrating to Biome built-ins + `ast-grep`):

1. **Semantic tokens only.** Style surfaces, text, borders, and states exclusively via [App.css](apps/desktop/ui/App.css) tokens (Tailwind utilities in TSX; `var(--*)` only in CSS/inline style objects). Use semantic translucent tokens (`--surface`, `--surface-hover`, `--hover`, `--selected`, `--muted`, `--*-surface`) or semantic opacity modifiers (`bg-primary/10`, `border-border/50`). Reject raw color literals (`#...`, `rgb()`, `oklch()`, `hsl()`), Tailwind palette classes (`bg-blue-500`), and raw `white`/`black` utilities (`bg-white/10`, `bg-black/50`).
2. **Controlled Tailwind type scale bound to `--ui-font-size`.** Use exclusively `text-{xs,sm,base,lg,xl,2xl,3xl}` (mapped to `calc(var(--ui-font-size) ...)` in [App.css](apps/desktop/ui/App.css); reserve `text-2xl` / `text-3xl` for Settings page headings). Reject `text-4xl`–`text-9xl`, arbitrary `text-[...]`, and retired `text-ui-*`.
3. **Single token source.** Declare custom CSS variables exclusively in [App.css](apps/desktop/ui/App.css).
4. **Zero raw `<button>` elements.** Never write raw HTML `<button>` tags in hand-written `apps/desktop/ui/` code (outside CLI-owned `components/ui/`). Use `Button` for action CTAs and `Pressable` for unstyled interactive rows, cards, disclosures, and Base UI triggers — both exported from [Button.tsx](apps/desktop/ui/components/Button.tsx).
5. **Fixed geometry on hover/press.** Shared buttons and controls communicate hover/active/expanded states strictly via color/opacity transitions (`transition-colors`), never `active:translate-y-*` press-shift jitter.
6. **Class merging & variants.** Use the `cn` package directly in hand-written UI (`import { cn } from "cn"`; zero custom `clsx`/`tailwind-merge` wrapper; [utils.ts](apps/desktop/ui/lib/utils.ts) only re-exports `cn` for `shadcn` CLI aliases); define variants with `class-variance-authority`.
7. **CLI-owned primitives & zero hand-rolled widgets.** Manage `apps/desktop/ui/components/ui/` exclusively via `bunx shadcn` (`base-nova`); place custom wrappers in `apps/desktop/ui/components/`. Before building any interactive widget, tabs, dialog, toast, popover, hover card, table, or chart, adopt the matching `shadcn` / `@base-ui/react` / `recharts` primitive — never hand-roll custom markup or `<svg>` substitutes.

## Themes & Color Tokens

- Aesthetic: calm, dense, neutral desktop-first AI workbench across `light` / `dark` / `system` modes (`.dark` class on root).
- Pair every `*-surface` fill with its matching `*-surface-foreground`.
- Reserve chromatic runtime tokens (`info`, `success`, `warning`, `destructive`) strictly for real states, never decoration. Use `--chart-1..6` for chart series, `--usage-heatmap-0..4` for activity heatmaps, `text-git-*` for Git statuses, and `bg-diff-*` for diff lines.
- Establish hierarchy via typography and neutral surface layering before adding borders or color.

| Role                   | Tokens                                                                                                                                                                                                                                                                     | Use                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Shell & sidebar        | `--sidebar`, `--sidebar-foreground`, `--sidebar-accent*`                                                                                                                                                                                                                   | Desktop root frame (Windows/Linux neutral matte shell `#ececee` / `#212121`), transparent left rail showing shell    |
| Canvas & containers    | `--background`/`--foreground`, `--panel`, `--composer-tray`, `--card*`, `--popover*`, `--menu*`, `--tooltip*`, `--toast`                                                                                                                                                   | Primary stage, docked panels, Settings cards (`bg-card`), elevated menus/popovers, same-theme tooltip, frosted toast |
| Inputs & neutral fills | `--input`, `--input-border`, `--input-border-hover`, `--input-border-focused`, `--surface`, `--surface-hover`, `--hover`, `--selected`, `--muted`, `--accent*`, `--tag`                                                                                                    | Editable fields, Home context tray, user bubbles, resource/usage groups, starter chips, hover/active rows            |
| Text & borders         | `--foreground` → `--muted-foreground` → `--subtle-foreground`; `--border`, `--border-subtle`, `--border-hover`, `--ring`                                                                                                                                                   | Translucent contrast hierarchy, hairline frames/dividers, neutral input focus border, accessible `:focus-visible`    |
| Utility overlays       | `--watermark`, `--overlay-scrim`, `--drop-overlay`, `--canvas-dot`                                                                                                                                                                                                         | Home watermark, modal scrim, drop overlay, canvas dots                                                               |
| Actions                | `--primary{,-hover,-foreground,-surface,-surface-foreground}`, `--secondary*`                                                                                                                                                                                              | Monochrome primary CTAs (Send, Stop) and neutral secondary actions                                                   |
| Runtime states         | `--{info,success,warning,destructive}` (`*-surface`, `*-surface-foreground`, `--destructive-{hover,foreground}`)                                                                                                                                                           | Runtime, permission (high-risk `full_access` stays `destructive`), validation, failure states                        |
| Data & dev chrome      | `--chart-1..6`, `--usage-heatmap-0..4`, `--ref-{file,skill,command,subagent}*`, `--message-user*`, `--diff-{added,removed}{,-foreground}`, `--git-{added,modified,deleted}`, `--provider-accent-*`, `--find-highlight{,-active}`, `--markdown-inline-code`, `--terminal-*` | 6-color charts, 5-step blue heatmap, inline references, user bubbles, diffs, Git statuses, search, code/terminal     |

## Typography

- **Families**: `font-sans` (OS native system sans for crisp CJK/Latin baseline), `font-mono tabular-nums` (`JetBrains Mono Variable` + explicit platform CJK sans fallback before generic `monospace` so CJK glyphs never fall back to serif/Songti), `font-serif` (`Source Serif 4 Variable`, brand marks only).
- **Dual-track scaling**: Appearance settings own independent **UI font size** (`12–20px`, default `14px`, writes `--ui-font-size` without altering root `html` `rem` geometry or icon sizing) and **Code font size** (`12–20px`, default `13px`, writes `--code-font-size`); global `Mod+=` / `Mod+-` / `Mod+0` shortcuts own independent native WebView whole-window zoom (`80–150%`).
- **Weights & code bodies**: `font-medium` (labels/headings), `font-semibold` (page/section titles); `.pamu-code-body` / `.pamu-terminal-body` for code, diff, and terminal bodies; `.pamu-home-greeting` reads container-measured `20–30px` single-line sizing.

| Utility               | Scale (`14px` base) | Roles                                                                               |
| --------------------- | ------------------- | ----------------------------------------------------------------------------------- |
| `text-3xl`/`text-2xl` | `30px` / `24px`     | Settings H1 (`text-2xl lg:text-3xl`)                                                |
| `text-xl`             | `18px`              | Dialog titles, Markdown H1                                                          |
| `text-lg`             | `16px`              | Card/section headings, Markdown H2, usage summary numbers                           |
| `text-base`           | `14px`              | Conversation messages, composer textarea, Markdown body, buttons, inputs, form rows |
| `text-sm`             | `12px`              | Tooltips, timestamps, secondary metadata, descriptions, badges, inline code         |
| `text-xs`             | `10px`              | Micro eyebrows, compact counts, tight inline indicators                             |

## Spacing, Sizing, Radius & Motion

- **4px rhythm**: `4px` (icon/text gap), `8px` (compact padding, inline gaps), `12px` (list/menu rows), `16px` (cards, panels), `20px–24px` (dialog interiors, major sections).
- **Flex resilience**: `min-w-0` on shrinking/truncating flex children; `min-h-0` on nested scrollable/split containers.
- **Icons & controls**: global `LucideProvider` `strokeWidth={1.5}`; icons `size-3`, `size-3.5`, `size-4` (default), `size-5`; align control heights to `Button` (`xs: h-5` 20px, `sm: h-6` 24px, `default: h-7` 28px, `lg: h-8` 32px; square `icon-*`) and `Input` (`h-7` default, `h-8` lg). Use `w-full` + `max-w-*` for content; fixed widths only for sidebars, menus, popovers, dialogs.
- **Radius** (step inward per visible rounded container: `rounded-xl` → `rounded-lg` → `rounded-md` → `rounded-sm`; non-rounded wrappers add zero levels):
  - Main canvas & sibling side panes: platform-aware (`rounded-md` 6px on Windows, `rounded-xl` 12px on macOS/Linux). Standard cards, panels, standalone popovers: `rounded-xl`.
  - Approved `rounded-2xl`: dialog shells (inner restarts at `rounded-xl`), composer shells, docked approval/question/recovery cards, frosted toasts. User message bubbles: `rounded-xl rounded-tr-xs`.
  - Menus: `rounded-lg` shell, `rounded-md` rows. Standalone popovers: `rounded-xl` shell, `rounded-lg` rows.
  - `rounded-full`: pills, circular Send/Stop buttons, status dots, switches only.
  - Controls: `rounded-md` (`6px`) for `xs`/`sm`/`default`, `rounded-lg` (`8px`) for `lg`/`icon-lg` and spacious form controls.
- **Elevation & motion**: contrast and hairline borders first (`shadow-composer-soft` for light composer shells, light shadow for floating overlays). Hover/active changes color only (fixed geometry, zero button press translate). Root mounts `MotionConfig reducedMotion="user"`; transitions `100ms–300ms` on `opacity`/`transform`/`flex-grow` (panels `200ms ease-out` locking content width, collapsibles `300ms ease-in-out`, dock switch `260ms/180ms`, overlays `100ms`, toast `200ms cubic-bezier(.77,0,.175,1)`). Honor `prefers-reduced-motion: reduce` across CSS, JS, streaming reveal, shimmer, progress, charts, and effort slider particles.

## Component Composition

- **Base UI (`base-nova`)**: use `render` props on triggers (never `asChild`); pass array values to `ToggleGroup`; use `HoverCard` (`@base-ui/react/preview-card`) for 0ms hover detail cards.
- **Shared wrappers first**: import from `apps/desktop/ui/components/` (`Button`, `Pressable`, `Overlays`, `FormField`, `ConfirmDialog`, `EmptyState`, `ClosableTabs`, `StatusAlert`, `StatusBadge`, `SegmentedControl`, `ToggleSwitch`, `AppToaster`, `motion/`, `icons/`) before raw `components/ui/`.
- **Buttons & pressables**: always import `Button` (for CTAs/action buttons) or `Pressable` (for interactive rows, cards, disclosures, and custom Base UI triggers) from [Button.tsx](apps/desktop/ui/components/Button.tsx); never write raw `<button>` tags; keep icon-only buttons square; one primary CTA per action group; zero press-shift transforms.
- **Inputs, overlays & feedback**: inputs use `bg-input border-input-border` + neutral `--border-hover` hover/focus and accessible `:focus-visible` ring (destructive solely for validation errors); `Switch` uses `32×18` / `28×16` with `bg-primary/30` unchecked track; `Tooltip` uses same-theme `bg-tooltip border border-border` without arrow (`delay={0}` globally, `delay={300}` in sidebar); transient notices route through `appToast` (`@base-ui/react/toast`, 4-item limit, `3s` default info/success timeout).
- **Charts & dev surfaces**: lazy-load `recharts` via `shadcn` `ChartContainer` (`components/ui/chart.tsx`) with 6-color `--chart-1..6`; user bubbles right-aligned `bg-message-user rounded-xl rounded-tr-xs` (`max-w-xl` when conversation `>= 624px`) with 120px long-input collapse; assistant prose directly on `bg-background` (`leading-[1.75]`); 4s `.pamu-shimmer-text` for active turns; monospace bordered cards for code, tables, and tool output.

## App Shell & Views

- **Shell frame**: default window `1200×800` (`min 800×560`); resizable left sidebar (`264px` default/min, max `50%`, `16px` keyboard stepping, transparent over `bg-sidebar` shell, `Mod+B`); workspace and side panes sit side-by-side inside platform outer padding (`6px` Windows, `4px` macOS/Linux) as platform-radius `border border-border-subtle bg-background` sheets with `200ms` animated open/close and automatic narrow-window collapse (`<480px` side pane, `<360px` sidebar).
- **Top strip (`h-12`)**: single bar with `data-tauri-drag-region` center gap and inline active thread title/stream indicator. Left (minimal on Home/Settings): brand/sidebar crossfade toggle, `+` when collapsed. Right: workspace/branch pill + Search (`Mod+F`) in Thread, conditional update pill, Help, terminal toggle (`Mod+J`), side-pane state toggle, Win/Linux window controls (`−`, dedicated maximize/restore glyph, `×`, delegated to rightmost open pane).
- **macOS titlebar**: `TitleBarStyle::Overlay` + `hiddenTitle`, top-left traffic-light inset, minimal native menu (`Quit`, `Close Window`, `Edit`, `View`).
- **Sidebar**: Workspace mode = brand header, New Task (`Ctrl+N`/`⌘N`), divider, expandable search/folder controls, workspace/thread tree with live status dots & right-aligned timestamps, bottom strip (theme toggle + Settings). Settings mode = responsive navigation rail (`68px` icon rail below `lg`, `268px` from `lg` up; `←` back, recessed search, grouped categories with `bg-selected`).
- **Home**: `max-w-2xl` axis with `29dvh` elastic top whitespace, 6-period width-measured greeting over centered canonical folded-ribbon `--watermark` (matching `public/pamu.svg`), double-layered composer (`bg-surface` context tray + `bg-input` `0.5px` bordered editor), waterfall-animated horizontal row of `h-8` starter pills, unified model/Provider picker.
- **Thread**: `max-w-6xl` (`1152px`) formal content axis across timeline, composer, queues, banners, and capsules; shared bottom Dock slot transitioning smoothly (`260ms`/`180ms`) between composer and inline approval/question cards while keeping queued follow-ups visible; centered `32px` status capsules (plan, changes, active subagents); left-side Turn Navigator (`>=2` user turns and `>=800px` conversation width); right side pane supports pinned `Files`/`Changes` tabs plus up to 8 closable read-only subagent detail tabs.
- **Settings**: `max-w-4xl` (`896px` padded frame, `832px` cards at `lg`), `text-2xl lg:text-3xl` page title, optional section headings, grouped `rounded-xl border border-border bg-card` cards with `px-4 py-3` rows and aligned `192px`/`280px` control columns (`bg-surface` for resource groups and usage summary/charts).

## A11y, IME, i18n & Gate

- **Shortcuts & CJK IME**: register global shortcuts in [shortcuts.ts](apps/desktop/ui/lib/shortcuts.ts); yield on `event.isComposing || event.keyCode === 229`.
- **Contrast & i18n**: `>= 4.5:1` contrast across both themes; `zh` + `en` via `i18next` with `~1.3×` text-expansion headroom.
- **Gate**: pass `bun run check:fast`, `bun run build`, and `bun run check:ci`; verify Light/Dark at `1200×800`, `1120×740`, and `800×560` with keyboard nav, CJK IME, and `prefers-reduced-motion: reduce`.
