# Pamu Design System

Single source of truth for frontend conventions, visual rules, token intent, and layout contracts in `apps/desktop/ui/`.

Numeric theme values live solely in [App.css](apps/desktop/ui/App.css); keep them out of documentation.

## Highest-Priority Constraints

Static token and scale rules (first three) are enforced by `bun run check:design`:

- **Semantic tokens only.** Style surfaces, text, borders, and states with semantic tokens from [App.css](apps/desktop/ui/App.css). Disallow raw color literals (`#...`, `rgb(...)`, `oklch(...)`), Tailwind palette classes (`bg-blue-500`), and ad-hoc `/opacity` utilities (`bg-primary/20`, `text-white/60`) in hand-written UI files.
- **`text-ui-*` scale only.** Size interface text with `text-ui-{xl,lg,reading,base,control,sm,xs}`. Disallow built-in Tailwind `text-xs`–`text-9xl` and arbitrary `text-[...]` sizes in application UI.
- **Single token file.** Declare custom CSS variables solely in [App.css](apps/desktop/ui/App.css).
- **Single class-merge exit.** Merge conditional classes via `cn()` from [utils.ts](apps/desktop/ui/lib/utils.ts) (never raw `"cn"`, which lacks `text-ui-*` class groups) and define variants with CVA.
- **CLI-owned primitives.** Manage `apps/desktop/ui/components/ui/` solely via `bunx shadcn` (`base-nova`); place custom wrappers in `apps/desktop/ui/components/`.

## Aesthetic & Themes

- Desktop-first AI workbench with a calm, dense, neutral operational aesthetic across Light and Dark themes.
- Theme modes: `system`, `light`, and `dark`; dark mode binds to `.dark` on the root element.

## Color Palette

### Surfaces

| Role                  | Tokens                                                                                     | Use                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Outer shell & sidebar | `--sidebar`, `--sidebar-foreground`, `--sidebar-accent`, `--sidebar-accent-foreground`     | Full-height window frame and left navigation rail                       |
| Canvas                | `--background`, `--foreground`                                                             | Primary workspace stage for Home, Thread, and Settings                  |
| Panel                 | `--panel`                                                                                  | Docked containers, single-shell thread composer, grouped settings cards |
| Composer tray         | `--composer-tray`                                                                          | Outer tray wrapping the Home double-layered composer                    |
| Card                  | `--card`, `--card-foreground`                                                              | Elevated content cards and recessed inner prompt box on Home            |
| Popover               | `--popover`, `--popover-foreground`                                                        | Floating overlays: menus, composer popovers, dialogs, tooltips          |
| Input                 | `--input`, `--input-border`                                                                | Editable fields and recessed search inputs                              |
| Neutral fills         | `--surface`, `--surface-hover`, `--selected`, `--muted`, `--accent`, `--accent-foreground` | Low-elevation pills, starter chips, hover fills, active rows            |
| Utility overlays      | `--watermark`, `--overlay-scrim`, `--drop-overlay`, `--canvas-dot`                         | Home watermark, modal scrim, file drop overlay, canvas dot pattern      |

### Text, Borders & Actions

| Role             | Tokens                                                                                                      | Use                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Text hierarchy   | `--foreground`, `--muted-foreground`, `--subtle-foreground`                                                 | Primary copy → secondary metadata/labels → placeholders/weak hints       |
| Borders & focus  | `--border`, `--border-subtle`, `--border-hover`, `--ring`                                                   | Default separators, hairline frames/dividers, hover borders, focus rings |
| Primary action   | `--primary`, `--primary-hover`, `--primary-foreground`, `--primary-surface`, `--primary-surface-foreground` | High-contrast monochrome primary CTAs (Send, Stop)                       |
| Secondary action | `--secondary`, `--secondary-foreground`                                                                     | Neutral secondary actions                                                |

### Semantic States & Developer Tokens

| Role             | Tokens                                                                                                                         | Use                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Runtime states   | `--info`, `--success`, `--warning`, `--destructive` (`*-surface` / `*-surface-foreground`, `--destructive-{hover,foreground}`) | Real runtime, permission, validation, or failure states      |
| User message     | `--message-user`, `--message-user-foreground`                                                                                  | Right-aligned user chat bubbles                              |
| In-thread find   | `--find-highlight`, `--find-highlight-active`                                                                                  | Search match highlights (`Mod+F`)                            |
| Diff             | `--diff-added`, `--diff-added-foreground`, `--diff-removed`, `--diff-removed-foreground`                                       | Added and removed diff lines                                 |
| Terminal         | `--terminal-background`, `--terminal-foreground`, `--terminal-{cursor,selection,ansi}-*`                                       | Terminal viewport, cursor, selection, and 16 ANSI colors     |
| Code editor      | `--editor-*`, `--syntax-*`                                                                                                     | CodeMirror 6 chrome and syntax highlighting                  |
| Inline code      | `--markdown-inline-code`                                                                                                       | Markdown inline code background                              |
| Git status       | `--git-added`, `--git-modified`, `--git-deleted`                                                                               | Git file status indicators                                   |
| Provider accents | `--provider-accent-{blue,emerald,amber,rose,violet,cyan,orange,slate}`                                                         | Light & Dark instance identity dots (`bg-provider-accent-*`) |

### Color Usage Rules

- Pair every `*-surface` fill with its matching `*-surface-foreground`; disallow decorative use of chromatic semantic tokens (`info`, `success`, `warning`, `destructive`).
- Establish hierarchy with typography and neutral surface layering before adding borders or color.
- Use `text-git-*` for Git file statuses and `bg-diff-*` for diff lines; never borrow generic status tokens.

## Typography

### Font Families

- **UI sans (`font-sans`)**: `Inter Variable`, falling back to `PingFang SC`, `Microsoft YaHei`, `Segoe UI`, `system-ui`.
- **UI mono (`font-mono`)**: `JetBrains Mono Variable` with `tabular-nums` for code, paths, commands, shortcuts, versions, and timestamps.
- **Display serif (`font-serif`)**: `Source Serif 4 Variable` (brand marks only).

### UI Font Scale

Scale interface typography solely via `--ui-font-size` (default `14px`); leave root `html` font size untouched so `rem`-based spacing, radii, and icons remain fixed.

| Token             | Formula                | Default | Primary roles                                           |
| ----------------- | ---------------------- | ------: | ------------------------------------------------------- |
| `text-ui-xl`      | `--ui-font-size + 8px` |    22px | Home greeting, Settings H1, dialog title                |
| `text-ui-lg`      | `--ui-font-size + 2px` |    16px | Card and section headings, Markdown H2                  |
| `text-ui-reading` | `--ui-font-size + 1px` |    15px | Conversation messages, composer textarea, Markdown body |
| `text-ui-base`    | `--ui-font-size`       |    14px | Setting labels, workspace titles, standard body, tables |
| `text-ui-control` | `--ui-font-size - 1px` |    13px | Sidebar rows, buttons, inputs, menu items, pills        |
| `text-ui-sm`      | `--ui-font-size - 2px` |    12px | Descriptions, metadata, tooltips, badges, inline code   |
| `text-ui-xs`      | `--ui-font-size - 3px` |    11px | Sidebar eyebrows, shortcut hints, compact timestamps    |

### Typography Rules

- Code, Diff, and terminal bodies use `.pamu-code-body` and `.pamu-terminal-body`; surrounding headers, controls, and metadata use `text-ui-*`.
- Use `font-medium` for labels and headings; reserve `font-semibold` for page or section titles.
- Separate size and color hierarchy: pair secondary copy with `text-muted-foreground` and weak metadata with `text-subtle-foreground`.

## Spacing & Sizing

Base spacing unit is `4px`.

- **Spacing rhythm**: `4px` (icon/text gap), `8px` (compact control padding and inline gaps), `12px` (list items and menu rows), `16px` (standard card and panel padding), `20px`–`24px` (dialog interiors and major sections).
- **Flex & scroll resilience**: add `min-w-0` on flex children that truncate or shrink; add `min-h-0` on nested scrollable or split containers.
- **Icon sizes**: `size-3`, `size-3.5`, `size-4` (default), `size-5`.
- **Control heights**: reuse `Button` size variants (`xs: h-6`, `sm: h-7`, `default: h-8`, `lg: h-9`, plus square `icon-xs` / `icon-sm` / `icon` / `icon-lg`).
- **Fluid widths**: prefer `w-full` + `max-w-*` for content; use fixed widths only for sidebars, menus, popovers, and dialogs.

## Radius

Radius follows visible container nesting, stepping inward from `rounded-xl` → `rounded-lg` → `rounded-md` → `rounded-sm`:

- **Layout wrappers** (flex containers, dividers, non-rounded regions) add zero radius levels.
- **Standard containers** (workspace sheet, cards, panels, standalone popovers, split panes) start at `rounded-xl`.
- **Approved `rounded-2xl` exceptions**: dialog shells, composer shells, user message bubbles, and docked approval/recovery cards above the composer. Inside dialogs, content containers restart at `rounded-xl`.
- **Menus** (`DropdownMenu`, context menus): `rounded-lg` shell with `rounded-md` item rows.
- **Standalone popovers** (composer popovers, status panels): `rounded-xl` shell with `rounded-lg` item rows.
- **Pills & circles**: reserve `rounded-full` strictly for pills, circular Send/Stop buttons, and status dots.
- **Basic controls** (buttons, inputs, triggers):

| Nearest rounded parent          | Control radius |
| ------------------------------- | -------------- |
| None, or `rounded-xl` and above | `rounded-lg`   |
| `rounded-lg`                    | `rounded-md`   |
| `rounded-md` / `rounded-sm`     | `rounded-sm`   |

## Components

- **Base UI (`base-nova`)**: pass `render` props on triggers instead of `asChild`; pass array values to `ToggleGroup`.
- **Buttons**: import `Button` from [Button.tsx](apps/desktop/ui/components/Button.tsx) (`default`, `outline`, `secondary`, `ghost`, `destructive`, `destructive-outline`, `link`); keep icon-only buttons square and limit each action group to one primary CTA.
- **Inputs**: use `bg-input border-input-border text-foreground` with `--ring` focus states; apply destructive styling solely for validation errors.
- **Cards & panels**: use `bg-panel border-border-subtle` for grouped settings and docked containers, and `bg-card` for elevated content cards.
- **Menus, popovers & dialogs**: use `bg-popover border-border` with compact rows, `bg-surface-hover` hover states, and checkmarks or trailing indicators for selected options.
- **Conversation & developer UI**: right-aligned `bg-message-user` bubbles for user messages; assistant prose directly on `bg-background`; `.pamu-shimmer-text` for active turn status; monospace bordered cards for code blocks, tables, and tool output.

## Elevation & Motion

- **Depth**: layer primarily with background contrast and hairline borders; reserve `shadow-composer-soft` for composer shells and light shadows for floating overlays.
- **Hover**: change surface, border, or text color only; keep geometry fixed.
- **Motion**: keep transitions `120ms`–`200ms` on `opacity` and `transform`; honor `prefers-reduced-motion: reduce` (globally enforced in [App.css](apps/desktop/ui/App.css)).

## Workspace Layout

Organize the window around a full-height left navigation rail paired with rounded workspace sheets.

### Shell & Top Strip

- Full-height left sidebar (`w-64`, collapsible via `Mod+B`) sits on `bg-sidebar`; primary workspace and side panes sit side-by-side inside `p-1.5` as sibling `rounded-xl border border-border-subtle bg-background` sheets.
- A single `h-11` top strip spans the workspace top edge with `data-tauri-drag-region` in the center gap; render active thread title and stream indicator inline rather than stacking a second header.
- Left strip stays minimal on Home/Settings (brand, sidebar toggle, and New Task `+` only when sidebar is collapsed). Right strip holds workspace/branch pill and Search (`Mod+F`) in Thread view, conditional update pill, Help, sidebar toggle (when open), terminal drawer toggle (`Mod+J`), side-pane toggle, and Win/Linux window controls (`−`, `□`, `×`, delegated to the rightmost open side pane).
- macOS uses `TitleBarStyle::Overlay` + `hiddenTitle`, reserving top-left inset for traffic lights in the sidebar (or top strip when collapsed) with a minimal native app menu (`Quit`, `Close Window`, `Edit`, `View`).

### Sidebar

- **Workspace mode**: compact brand header, primary New Task (`Ctrl+N` / `⌘N`) and Agent Marketplace rows, divider, expandable search/folder controls, workspace/thread tree with right-aligned timestamps, and a compact bottom strip (theme toggle + Settings).
- **Settings mode**: left sidebar transforms into the Settings navigation rail (`←` back control, recessed search input, grouped category items with `bg-selected`).

### Home & Thread

- **Home**: centered time-of-day greeting over `--watermark`, double-layered composer (`bg-composer-tray` outer workspace/branch bar + `bg-card` inner prompt input), and one horizontal row of compact starter pills (`h-8`).
- **Thread composer**: single-shell `rounded-2xl border border-border bg-panel shadow-composer-soft` container with circular monochrome Send/Stop (`size-7 rounded-full bg-primary text-primary-foreground`).
- **Docked cards**: dock approval, question, restart-recovery cards (`rounded-2xl`), and compact status pills centered at `max-w-3xl` directly above the thread composer.

### Settings

- `text-ui-xl` page title, optional section headings, and grouped `rounded-xl border border-border-subtle bg-panel` containers with `divide-y divide-border-subtle` rows and compact dropdown or switch controls.

## Accessibility & Localization

- **Keyboard & CJK IME**: register every global shortcut in [shortcuts.ts](apps/desktop/ui/lib/shortcuts.ts) and yield whenever `event.isComposing || event.keyCode === 229`.
- **Contrast**: maintain >= 4.5:1 text contrast on all semantic and neutral surfaces in both themes; pair semantic status colors with readable text.
- **Localization**: support `zh` and `en` via `i18next` with ~1.3× text-expansion headroom without relying solely on aggressive truncation.

## Runtime Validation

- **External input schema**: use centralized type guards for single-boundary inputs; use `zod` as the sole frontend schema library when multiple boundaries validate the same structure.

## Verification Gate

1. `bun run check:design` passes with zero violations.
2. `bun run lint` and `bun run build` pass cleanly.
3. Visual inspection passes in Light and Dark themes at default (`1120×740`) and narrow (`800×560`) sizes, with keyboard navigation and CJK IME verified.
