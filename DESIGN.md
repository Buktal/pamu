# Pamu Design System

Single source of truth for frontend visual conventions, semantic tokens, component composition, and workspace layout in `apps/desktop/ui/`. Numeric theme values live solely in [App.css](apps/desktop/ui/App.css).

## Hard Constraints

First three rules are statically enforced by `bun run check:design`:

- **Semantic tokens only.** Style surfaces, text, borders, and states exclusively via tokens from [App.css](apps/desktop/ui/App.css) (in TSX use `@theme inline` Tailwind utilities like `bg-panel` / `text-muted-foreground`; use `var(--*)` only in CSS or inline style objects). For translucent fills, use `--surface`, `--surface-hover`, `--selected`, `--muted`, or `--*-surface` — never raw color literals (`#...`, `rgb(...)`, `oklch(...)`), Tailwind palette classes (`bg-blue-500`), or ad-hoc `/opacity` modifiers (`bg-primary/20`).
- **`text-ui-*` scale only.** Size application UI text exclusively with `text-ui-{xl,lg,reading,base,control,sm,xs}` — never built-in Tailwind `text-xs`–`text-9xl` or arbitrary `text-[...]`.
- **Single token source.** Declare custom CSS variables exclusively in [App.css](apps/desktop/ui/App.css).
- **Single class-merge exit.** Merge conditional classes via `cn()` from [utils.ts](apps/desktop/ui/lib/utils.ts) (never raw `"cn"`, which lacks `text-ui-*` class groups); define variants with CVA.
- **CLI-owned primitives.** Manage `apps/desktop/ui/components/ui/` exclusively via `bunx shadcn` (`base-nova`); place custom wrappers in `apps/desktop/ui/components/`.

## Aesthetic & Themes

- Calm, dense, neutral desktop-first AI workbench across Light and Dark themes.
- Theme modes: `system`, `light`, `dark`; dark mode binds to `.dark` on the root element.

## Color Tokens

### Semantic Role Map

| Role               | Tokens                                                                                                                                                                                                                 | Use                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell & sidebar    | `--sidebar`, `--sidebar-foreground`, `--sidebar-accent*`                                                                                                                                                               | Window frame and full-height left rail                                                                                                                |
| Canvas             | `--background`, `--foreground`                                                                                                                                                                                         | Primary stage (Home, Thread, Settings)                                                                                                                |
| Panel              | `--panel`                                                                                                                                                                                                              | Docked containers, thread composer, grouped settings cards                                                                                            |
| Composer tray      | `--composer-tray`                                                                                                                                                                                                      | Outer tray of Home double-layered composer                                                                                                            |
| Card               | `--card`, `--card-foreground`                                                                                                                                                                                          | Elevated content cards, Home recessed prompt box                                                                                                      |
| Popover            | `--popover`, `--popover-foreground`                                                                                                                                                                                    | Floating overlays (menus, popovers, dialogs, tooltips)                                                                                                |
| Input              | `--input`, `--input-border`                                                                                                                                                                                            | Editable fields and recessed search inputs                                                                                                            |
| Neutral fills      | `--surface`, `--surface-hover`, `--selected`, `--muted`, `--accent*`                                                                                                                                                   | Low-elevation pills, starter chips, hover fills, active rows                                                                                          |
| Utility overlays   | `--watermark`, `--overlay-scrim`, `--drop-overlay`, `--canvas-dot`                                                                                                                                                     | Home watermark, modal scrim, drop overlay, canvas dots                                                                                                |
| Text hierarchy     | `--foreground`, `--muted-foreground`, `--subtle-foreground`                                                                                                                                                            | Primary copy → secondary labels/metadata → placeholders/weak hints                                                                                    |
| Borders & focus    | `--border`, `--border-subtle`, `--border-hover`, `--ring`                                                                                                                                                              | Separators, hairline frames/dividers, hover borders, focus rings                                                                                      |
| Actions            | `--primary{,-hover,-foreground,-surface,-surface-foreground}`, `--secondary*`                                                                                                                                          | Monochrome primary CTAs (Send, Stop) and neutral secondary actions                                                                                    |
| Runtime states     | `--{info,success,warning,destructive}` (`*-surface`, `*-surface-foreground`, `--destructive-{hover,foreground}`)                                                                                                       | Real runtime, permission, validation, or failure states                                                                                               |
| Conversation & dev | `--message-user*`, `--diff-{added,removed}{,-foreground}`, `--git-{added,modified,deleted}`, `--provider-accent-*`, `--find-highlight{,-active}`, `--markdown-inline-code`, `--terminal-*`, `--editor-*`, `--syntax-*` | User bubbles, diff lines, Git statuses, instance dots (`bg-provider-accent-*`), search, code/terminal chrome (see [App.css](apps/desktop/ui/App.css)) |

### Usage Rules

- Pair every `*-surface` fill with its matching `*-surface-foreground`; reserve chromatic semantic tokens (`info`, `success`, `warning`, `destructive`) for real states, never decoration.
- Build hierarchy through typography and neutral surface layering before adding borders or color.
- Use `text-git-*` for Git file statuses and `bg-diff-*` for diff lines; never substitute generic status tokens.

## Typography

- **Families** (stacks defined in [App.css](apps/desktop/ui/App.css)): `font-sans` for UI, `font-mono` with `tabular-nums` for code/paths/commands/shortcuts/versions/timestamps, `font-serif` for brand marks only.
- **Scaling**: scale interface typography solely via `--ui-font-size`; leave root `html` font size untouched so `rem`-based spacing, radii, and icons stay fixed.
- **Weights & code bodies**: `font-medium` for labels/headings, `font-semibold` for page/section titles; use `.pamu-code-body` / `.pamu-terminal-body` for code, diff, and terminal bodies with `text-ui-*` for surrounding headers and metadata.

| Token             | Primary roles                                           |
| ----------------- | ------------------------------------------------------- |
| `text-ui-xl`      | Home greeting, Settings H1, dialog titles               |
| `text-ui-lg`      | Card and section headings, Markdown H2                  |
| `text-ui-reading` | Conversation messages, composer textarea, Markdown body |
| `text-ui-base`    | Setting labels, workspace titles, standard body, tables |
| `text-ui-control` | Sidebar rows, buttons, inputs, menu items, pills        |
| `text-ui-sm`      | Descriptions, metadata, tooltips, badges, inline code   |
| `text-ui-xs`      | Sidebar eyebrows, shortcut hints, compact timestamps    |

## Spacing & Sizing

- **4px base rhythm**: `4px` (icon/text gap), `8px` (compact control padding, inline gaps), `12px` (list/menu rows), `16px` (cards, panels), `20px–24px` (dialog interiors, major sections).
- **Flex & scroll resilience**: `min-w-0` on shrinking/truncating flex children; `min-h-0` on nested scrollable or split containers.
- **Icons & controls**: icons `size-3`, `size-3.5`, `size-4` (default), `size-5`; align control heights to `Button` sizes (`xs: h-6`, `sm: h-7`, `default: h-8`, `lg: h-9`, plus square `icon-*`).
- **Fluid widths**: `w-full` + `max-w-*` for content; fixed widths only for sidebars, menus, popovers, and dialogs.

## Radius

Step inward by visible container nesting (`rounded-xl` → `rounded-lg` → `rounded-md` → `rounded-sm`):

- **Non-rounded layout wrappers** add zero nesting levels.
- **Standard containers** (workspace sheets, cards, panels, standalone popovers, split panes): `rounded-xl`.
- **Approved `rounded-2xl` exceptions**: dialog shells (inner containers restart at `rounded-xl`), composer shells, user message bubbles, and docked approval/recovery cards above the composer.
- **Menus** (`DropdownMenu`, context menus): `rounded-lg` shell, `rounded-md` rows. **Standalone popovers**: `rounded-xl` shell, `rounded-lg` rows.
- **Pills & circles**: `rounded-full` strictly for pills, circular Send/Stop buttons, and status dots.
- **Basic controls** (buttons, inputs, triggers):

| Nearest rounded parent      | Control radius |
| --------------------------- | -------------- |
| None, or `rounded-xl`+      | `rounded-lg`   |
| `rounded-lg`                | `rounded-md`   |
| `rounded-md` / `rounded-sm` | `rounded-sm`   |

## Components

- **Base UI (`base-nova`)**: pass `render` props on triggers instead of `asChild`; pass array values to `ToggleGroup`.
- **Reuse composition layer**: import from `apps/desktop/ui/components/` (`Button`, `Overlays`, `FormField`, `ConfirmDialog`, `EmptyState`, `ClosableTabs`, `StatusAlert`, `StatusBadge`, `SegmentedControl`, `ToggleSwitch`) before styling raw `components/ui/` primitives.
- **Buttons**: import `Button` from [Button.tsx](apps/desktop/ui/components/Button.tsx); keep icon-only buttons square and limit each action group to one primary CTA.
- **Inputs & overlays**: use `bg-input border-input-border` with `--ring` focus (destructive styling solely for validation errors); compact overlay rows use `bg-surface-hover` and checkmarks/trailing indicators for selected items.
- **Conversation & dev UI**: right-aligned `bg-message-user` user bubbles; assistant prose directly on `bg-background`; `.pamu-shimmer-text` for active turns; monospace bordered cards for code, tables, and tool output.

## Elevation & Motion

- **Depth**: contrast and hairline borders first; reserve `shadow-composer-soft` for composer shells and light shadows for floating overlays.
- **Hover**: color changes only (surface, border, text); keep geometry fixed.
- **Motion**: `120ms–200ms` transitions on `opacity`/`transform`; honor `prefers-reduced-motion: reduce` (CSS globally enforced in [App.css](apps/desktop/ui/App.css)).

## Workspace Layout

### Shell & Top Strip

- Full-height left sidebar (`w-64`, `Mod+B`) on `bg-sidebar`; primary workspace and side panes sit side-by-side inside `p-1.5` as sibling `rounded-xl border border-border-subtle bg-background` sheets.
- Single `h-11` top strip with `data-tauri-drag-region` in the center gap; show active thread title and stream indicator inline (no stacked second header).
- Left strip stays minimal on Home/Settings (brand, sidebar toggle, New Task `+` only when sidebar is collapsed). Right strip holds workspace/branch pill and Search (`Mod+F`) in Thread view, conditional update pill, Help, sidebar toggle (when open), terminal drawer toggle (`Mod+J`), side-pane toggle, and Win/Linux window controls (`−`, `□`, `×`, delegated to the rightmost open side pane).
- macOS uses `TitleBarStyle::Overlay` + `hiddenTitle`, reserving top-left traffic-light inset in the sidebar (or top strip when collapsed) with a minimal native app menu (`Quit`, `Close Window`, `Edit`, `View`).

### Sidebar

- **Workspace mode**: compact brand header, New Task (`Ctrl+N` / `⌘N`) and Agent Marketplace rows, divider, expandable search/folder controls, workspace/thread tree with right-aligned timestamps, compact bottom strip (theme toggle + Settings).
- **Settings mode**: transforms into Settings navigation rail (`←` back, recessed search input, grouped category items with `bg-selected`).

### Home, Thread & Settings

- **Home**: centered time-of-day greeting over `--watermark`, double-layered composer (`bg-composer-tray` workspace/branch bar + `bg-card` prompt input), and one horizontal row of `h-8` starter pills.
- **Thread**: single-shell `rounded-2xl border border-border bg-panel shadow-composer-soft` composer with circular monochrome Send/Stop (`size-7 rounded-full bg-primary text-primary-foreground`); dock approval/question/restart-recovery cards (`rounded-2xl`) and compact status pills centered at `max-w-3xl` directly above it.
- **Settings**: `text-ui-xl` page title, optional section headings, grouped `rounded-xl border border-border-subtle bg-panel` cards with `divide-y divide-border-subtle` rows and compact dropdown/switch controls.

## Accessibility & Localization

- **Keyboard & CJK IME**: register every global shortcut in [shortcuts.ts](apps/desktop/ui/lib/shortcuts.ts); yield whenever `event.isComposing || event.keyCode === 229`.
- **Contrast**: `>= 4.5:1` text contrast across all surfaces in both themes; pair semantic status colors with readable text.
- **Localization**: support `zh` and `en` via `i18next` with ~1.3× text-expansion headroom without relying solely on aggressive truncation.

## Verification Gate

1. `bun run check:fast` (`check:design`, Biome lint/format, structure rules) and `bun run build` pass cleanly.
2. Visual inspection passes in Light and Dark themes at default (`1120×740`) and narrow (`800×560`) sizes, with keyboard navigation and CJK IME verified.
