---
name: Inlet
description: One ink, six channels. The management interface of a self-hosted place your apps report to.
colors:
  rail: "oklch(0.966 0.005 215)"
  background: "oklch(0.992 0.002 215)"
  card: "oklch(1 0 0)"
  ink: "oklch(0.225 0.018 235)"
  muted-ink: "oklch(0.49 0.018 230)"
  border: "oklch(0.905 0.008 215)"
  brand-teal: "oklch(0.51 0.088 192)"
  feedback-ochre: "oklch(0.522 0.112 68)"
  crash-coral: "oklch(0.537 0.182 32)"
  analytics-blue: "oklch(0.52 0.17 256)"
  config-violet: "oklch(0.53 0.18 300)"
  email-magenta: "oklch(0.49 0.18 340)"
  support-moss: "oklch(0.37 0.09 130)"
  destructive: "oklch(0.53 0.2 25)"
typography:
  headline:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    letterSpacing: "-0.015em"
  title:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
  body:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
  label:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  code:
    fontFamily: "JetBrains Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12.5px"
    fontWeight: 400
  wordmark:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "19px"
    fontWeight: 700
    letterSpacing: "-0.03em"
  micro:
    fontFamily: "Hanken Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 600
rounded:
  sm: "6px"
  md: "8px"
  lg: "12px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.background}"
    rounded: "{rounded.md}"
    height: "36px"
  card:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "20px"
---

# Design System: Inlet

Values above are the light theme. `src/index.css` is the source for both themes; the product rules
behind them are `docs/prd/foundations.md`, sections 20.4 and 20.5.

## Overview

**One ink, six channels.** The frame is quiet: sea-grey neutrals, ink type, ink buttons. Colour is
spent on one question, which of the six kinds of evidence is on screen, and answers it the same way
on every page.

## Colors

- **Ink** carries type, primary buttons, checked boxes and the mark's block.
- **The accent** (`--primary`) carries selection, focus, chart marks, live badges, switches and the
  mark's dot. It is teal by default. `AppShell module="…"` writes `data-module` on the root element,
  which changes it to that database type's hue, dialogs and menus included.
- **Rail** is the sidebar, code and table heads; **background** the page; **card** panels and fields.
- `--series-1` to `--series-10` are for charts with two or more series, in that order. One series
  uses the accent.

- The six hues are set apart by eye, not by hue alone: under a colour-vision deficiency some pairs
  meet (violet and blue, magenta and teal), which is why the next rule holds everywhere. Email's
  magenta reads at 6.8:1 on the page and 6.9:1 on a card in the light theme, 7.1:1 and 6.6:1 in the
  dark one. Support's moss green had no free place among the hues, so its lightness sets it apart: darker
  than the others in the light theme (10:1 on a card), paler in the dark one (11:1). It is not the green of
  success, and never stands for it.

**The Never Alone Rule.** A hue always has an icon and a word beside it.

## Typography

Hanken Grotesk everywhere, on a fixed scale. JetBrains Mono only for what is typed or pasted: IDs,
keys, event names, JSON, code, stack frames. Counts and dates take `.numeric` (tabular figures).
Sentence case; no uppercase labels.

## Layout

- Sidebar 16rem, header 3.25rem, page gutters 16, 24 and 32px. The page uses the full width.
- Extra width buys columns: a definition beside its results, answers beside metadata, a live preview
  beside the form builder. Prose stops at 84ch and settings fields at 48rem.
- Forms of settings sit in `.settings`: what a setting is on the left, its control on the right.
- Base grids name `grid-cols-1`, so a long code line scrolls in its box and not the page.
- A figure strip is one panel divided by hairlines, not a row of cards.

## Elevation & Depth

Borders separate; shadows are for what floats. `shadow-xs` on panels and controls, `shadow-md` on
menus and chart tooltips, `shadow-lg` on dialogs. In the dark theme, higher surfaces are lighter.

## Shapes

8px controls, 12px panels, full pills for badges and nothing else. Bars are square at the baseline
and rounded at the data end.

## Components

- **Tabs** have three looks (`TabsList look`): `line` for a page's tabs, `segmented` for views of one
  thing, `side` for the panels of Settings. Never nest two of the same look.
- **PageHeader** is the only page title. With `module` it shows the type's icon. The support inbox has none: it takes the height of the window, and the switcher above it says the name.
- **A conversation** tells its three kinds apart by side, label and colour: a message on the left on a card, a reply on the right on the accent's tint, a note across in a dashed frame with its icon. What arrives moves nothing: it is announced, and reached by a button.
- **The panel beside a conversation** begins with who it is, then crashes, then the rest. Its parts are drawn from the top as they answer, so nothing is pushed down. One that is late or failed keeps a line of one height with its button; one with nothing has no heading. The box about claims stands once, at its head; a part has one line before its data, and the box only for what the head does not name.
- **CodeBlock** always has its copy button; **RuntimeSnippets** shows one runtime at a time.
- **EmptyState** says what would be here and offers the one next step.
- **A block of a message** has one frame, and its texts have none until the pointer or the cursor is on them (`QUIET`). A table of short fields names its columns once, at its head.
- **AskBeforeLeaving** stands in every form whose changes a press elsewhere would lose, one on a page: the router holds a single one. A dialog gives the focus back
  to what opened it; what removes a line moves it to the button that adds one.
- **Logo** is one path and one circle, shared with `public/favicon.svg`. Keep them, and the README's `docs/logo-light.svg` and `docs/logo-dark.svg`, in step.

## Do's and Don'ts

- **Do** put a new database type in `lib/modules.ts`; the sidebar, switcher, Go to and project list
  read it from there.
- **Do** check both themes, 390px and 1920px before calling a screen done.
- **Don't** use the accent for a primary button or for body text.
- **Don't** draw a second vertical axis; give the second measure its own row.
- **Don't** give hosted forms (`/f/`) or the reference renderer any of this: they are unbranded.
