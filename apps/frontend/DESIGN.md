---
name: Bookify
description: Prussian-slate library rail and drafting-vellum split workspace for citation-grounded document analysis.
colors:
  drafting-blue: "#2563EB"
  citation-ink: "#1D4ED8"
  citation-wash: "#EFF6FF"
  prussian-rail: "#16222F"
  rail-border: "#243447"
  vellum-canvas: "#FAFBFD"
  paper-white: "#FFFFFF"
  drafting-well: "#F1F4F8"
  ink-slate: "#0F172A"
  slate-body: "#1E293B"
  slate-muted: "#475569"
  hairline-border: "#E2E8F0"
  input-rule: "#CBD5E1"
  crimson-alert: "#DC2626"
typography:
  headline:
    fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.02em"
  title:
    fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.02em"
  body:
    fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.78
    letterSpacing: "0em"
  label:
    fontFamily: "IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "10px"
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: "0.14em"
  caption:
    fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.67
    letterSpacing: "0em"
rounded:
  none: "0px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.drafting-blue}"
    textColor: "{colors.paper-white}"
    typography: "{typography.caption}"
    rounded: "{rounded.none}"
    padding: "0 14px"
    height: "32px"
  button-secondary:
    backgroundColor: "{colors.vellum-canvas}"
    textColor: "{colors.ink-slate}"
    typography: "{typography.caption}"
    rounded: "{rounded.none}"
    padding: "0 14px"
    height: "32px"
  chip-citation:
    backgroundColor: "{colors.citation-wash}"
    textColor: "{colors.citation-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "2px 6px"
  input-composer:
    backgroundColor: "{colors.paper-white}"
    textColor: "{colors.ink-slate}"
    typography: "{typography.body}"
    rounded: "{rounded.none}"
    padding: "12px 14px"
  card-empty-state:
    backgroundColor: "{colors.paper-white}"
    textColor: "{colors.ink-slate}"
    rounded: "{rounded.none}"
    padding: "24px"
---

# Design System: Bookify

## Overview

**Creative North Star: "Drafting Vellum & Prussian Rail"**

Bookify is a three-pane research and document analysis workspace built around the contrast between a deep Prussian-slate library rail (`#16222F`) and a bright vellum reading stream (`#FAFBFD`) paired with a cool drafting-well document viewer (`#F1F4F8`). Every visual decision favors sustained reading legibility and fast verification: prose sits in a `66ch` column anchored by a `2px` drafting-blue rule, and every claim links directly to a tabular monospace coordinate (`p. 4`, `chunk 2`) that jumps the live viewer to the exact source location.

The interface rejects rounded SaaS cards, drop shadows, and decorative gradients in favor of sharp `0px` geometry, `1px` structural hairlines, and quiet tonal surface stepping. Both light and dark themes share the same architectural grid, shifting in dark mode to deep slate (`#0F172A` canvas, `#0B111A` rail and well, `#16222F` card surfaces) with luminous blue (`#3B82F6`) accents.

**Key Characteristics:**
- Zero-radius drafting geometry (`0px` across all containers, buttons, inputs, and citation chips).
- Prussian-slate left library rail (`264px`) anchoring light vellum (`#FAFBFD`) and drafting-well (`#F1F4F8`) panes.
- Flat elevation model using `1px` hairlines (`#E2E8F0`) and tonal contrast instead of box shadows.
- `IBM Plex Sans` for UI and dense prose paired with `IBM Plex Mono` (`tabular-nums`) for coordinates, counts, and metadata labels.

## Colors

The palette pairs one saturated drafting-blue accent with cool slate neutrals and a dedicated dark Prussian rail.

### Primary
- **Drafting Blue** (`#2563EB` light / `#3B82F6` dark): Primary actions (`Upload`, `Choose document`, `Sign up`, `Send`), active `2px` tab and row indicators, assistant left rules, and hover states on citation coordinates.
- **Citation Ink** (`#1D4ED8` light / `#DBEAFE` dark): High-contrast label text inside clickable coordinate tags and status badges.
- **Citation Wash** (`#EFF6FF` light / `#1E3A8A` dark): Subtle tinted fill for coordinate badges, citation buttons, and empty-state icon wells.

### Neutral
- **Prussian Rail** (`#16222F` light / `#0B111A` dark): Background of the desktop document library sidebar (`264px`), mobile top bar, and light-mode user message blocks.
- **Rail Border** (`#243447` light / `#1E293B` dark): `1px` structural dividers inside the Prussian rail.
- **Vellum Canvas** (`#FAFBFD` light / `#0F172A` dark): Primary chat stream background and active library row surface in light mode.
- **Paper White** (`#FFFFFF` light / `#16222F` dark): Pane headers (`52px`), chat composer container, and empty-state card surface.
- **Drafting Well** (`#F1F4F8` light / `#0B111A` dark): Recessed background behind the PDF/text viewer and insights pane.
- **Ink Slate** (`#0F172A` light / `#F1F5F9` dark): Primary headings, active titles, and body prose.
- **Slate Body** (`#1E293B` light / `#E2E8F0` dark): Secondary foreground copy.
- **Slate Muted** (`#475569` light / `#94A3B8` dark): Helper hints, timestamps, metadata labels, and inactive tab labels.
- **Hairline Border** (`#E2E8F0` light / `#243447` dark): `1px` pane dividers, header rules, and container outlines.
- **Input Rule** (`#CBD5E1` light / `#334155` dark): `1px` resting border on the chat composer before focus shifts it to Drafting Blue.
- **Crimson Alert** (`#DC2626` light / `#EF4444` dark): Error messages, failed indexing copy, and destructive delete hover states.

### Named Rules
**The Rare Blue Rule.** Drafting Blue (`#2563EB`) is reserved strictly for primary actions, active selection indicators, and navigable citation coordinates so clickable evidence stands out immediately from prose.
**The Rail Contrast Rule.** The library rail stays dark (`#16222F` in light mode, `#0B111A` in dark mode) to anchor the workspace edge and separate document switching from reading.

## Typography

**Display & Body Font:** `IBM Plex Sans` (fallback: `ui-sans-serif, system-ui, sans-serif`)
**Label & Coordinate Font:** `IBM Plex Mono` (fallback: `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`)

**Character:** Technical editorial clarity. `IBM Plex Sans` handles dense multi-paragraph answers without visual fatigue, while `IBM Plex Mono` with `tabular-nums` keeps page numbers, chunk counts, and uppercase micro-labels crisp and aligned.

### Hierarchy
- **Headline** (`600`, `16px`, `1.35` line-height, `-0.02em` tracking): Empty-state card headings (`Start with a document`).
- **Title** (`600`, `13.5px`, `1.4` line-height, `-0.02em` tracking): `Bookify` wordmark and active document titles in the `52px` pane headers.
- **Body** (`400`, `13.5px`, `24px` / `1.78` line-height, `0em` tracking, `66ch` max-width on assistant turns): User prompts and assistant markdown answers.
- **Label** (`500`, `10px`–`11px`, `1.4` line-height, `0.06em`–`0.14em` tracking, uppercase monospace): Section labels (`LIBRARY`, `YOU`, `ASSISTANT`, `SOURCES`), document metadata (`PDF · READY`), and coordinate tags (`p. 4`).
- **Caption** (`400`, `12px`, `20px` / `1.67` line-height): Empty-state descriptions, button labels, and starter prompt chips.

### Named Rules
**The 66ch Measure Rule.** Assistant responses are capped at `66ch` (`max-w-[66ch]`) inside a `720px` centered stream so long analytical answers remain scannable.
**The Tabular Coordinate Rule.** All page numbers, chunk counts, document counters, and guest chat quotas use `IBM Plex Mono` with `tabular-nums` so numbers never jitter as state updates.

## Layout

Bookify uses a viewport-locked (`100dvh`, `overflow-hidden`) split-pane shell where each pane scrolls independently via `ScrollArea` and native scrollbars are hidden.

- **Desktop (`xl:` / `1280px+`):** Three-column split:
  1. **Library Rail (`264px` fixed):** `52px` brand/upload header, URL import bar, scrollable document list, and pinned guest/auth footer.
  2. **Chat Stream (`1fr` flexible):** `52px` coordinate header, centered `720px` message stream (`28px` vertical turn gap, `24px` horizontal padding), and docked bottom composer.
  3. **Document Panel (`500px` at `xl`, `560px` at `2xl`):** `52px` tab bar (`PDF` / `Insights`) over the `#F1F4F8` drafting well.
- **Tablet (`md:` / `768px–1279px`):** Two-column split (`1fr` chat + `45%`–`46%` document panel) with a `52px` Prussian-slate mobile top bar replacing the rail.
- **Mobile (`< 768px`):** `52px` Prussian-slate top bar + `36px` two-tab switcher (`chat` / `document`) toggling full-width panes.

## Elevation & Depth

This system uses **no box shadows**. Depth and hierarchy are established exclusively through tonal surface stepping (Prussian rail `#16222F` -> Vellum canvas `#FAFBFD` -> Paper white `#FFFFFF` -> Drafting well `#F1F4F8`) and `1px` structural hairlines (`#E2E8F0` / `#243447`).

### Named Rules
**The Flat-By-Default Rule.** Surfaces carry zero elevation shadows at rest or on hover; interactive state changes use background tint shifts, border-color transitions, or `2px` accent rules.

## Shapes

Every structural element—panes, buttons, inputs, citation tags, cards, and code blocks—uses sharp `0px` corners enforced globally (`--radius: 0px`). Borders are `1px` solid hairlines, with `2px` directional borders reserved for active states (`border-l-2` on active library rows and assistant messages; `border-b-2` on active panel tabs). The only circular elements are `6px`–`8px` status indicator dots (`rounded-full`) for document indexing state.

## Components

Components feel crisp, architectural, and responsive to hover and keyboard focus without playful bounce or rounded softness.

### Buttons
- **Shape:** Sharp rectangular corners (`0px` radius).
- **Primary:** Drafting Blue (`#2563EB`) fill, `#FFFFFF` text, `32px` height (`28px` in compact rail/mobile headers), `0 14px` horizontal padding, `12px` medium `IBM Plex Sans`. Hover shifts to `90%` opacity.
- **Secondary / Outline:** Vellum (`#FAFBFD`) or transparent fill with `1px solid #E2E8F0` border (`1px solid #243447` on the dark rail), `32px` height, `0 14px` padding; hover fills `#F1F4F8` (or `rgba(255,255,255,0.08)` on the rail).
- **Icon Actions:** `28px × 28px` (`size-7`) or `32px × 32px` (`size-8`) square hit targets with `1px` border on focus/hover.

### Citation Chips
- **Style:** `#EFF6FF` fill, `1px solid rgba(37,99,235,0.25)` border, `#1D4ED8` text, `2px 6px` padding, `11px` `IBM Plex Mono` `tabular-nums`, `0px` radius.
- **State:** Hovering or focusing flips to `#2563EB` fill with `#FFFFFF` text; non-navigable fallback chips use `#F1F4F8` fill and `#475569` text.

### Cards / Containers
- **Corner Style:** `0px` radius.
- **Background:** `#FFFFFF` on `#FAFBFD` or `#F1F4F8` wells (empty-state card, PDF page placeholder).
- **Shadow Strategy:** Flat (`none`).
- **Border:** `1px solid #E2E8F0`.
- **Internal Padding:** `24px` (`p-6`) on empty-state cards; `32px` (`p-8`) on paper placeholders.

### Inputs / Composer
- **Style:** `#FFFFFF` container with `1px solid #CBD5E1` outer border, `0px` radius, borderless `13.5px` textarea (`52px` min-height, `160px` max-height) above a `1px solid #E2E8F0` bottom action bar.
- **Focus:** Outer container border shifts to `#2563EB` (`focus-within:border-primary`); global `:focus-visible` uses a `2px solid #2563EB` outline with `2px` offset.
- **Disabled:** Reduced opacity (`30%`–`40%`) and `not-allowed` cursor while indexing or awaiting input.

### Navigation
- **Library Rows:** Full-width rows separated by `1px` `#243447` hairlines, `2px` left accent border (`transparent` at rest, `#2563EB` when active with `#FAFBFD` fill and `#0F172A` ink), `12.5px` truncated title, and `10px` uppercase mono status/chunk line.
- **Panel Tabs:** `52px` height header (`36px` on mobile pane switcher) with `12.5px` medium labels and a `2px` bottom border (`#2563EB` active, `transparent` inactive).

## Do's and Don'ts

### Do:
- **Do** keep every pane, button, input, and citation tag at `0px` border radius to preserve the drafting-vellum geometry.
- **Do** pair `IBM Plex Mono` (`tabular-nums`) with all page coordinates, chunk counts, and uppercase micro-labels.
- **Do** use `1px` hairlines and tonal surface stepping (`#16222F`, `#FAFBFD`, `#FFFFFF`, `#F1F4F8`) instead of shadows to separate regions.
- **Do** anchor assistant responses with a `2px` Drafting Blue left rule and cap prose width at `66ch`.

### Don't:
- **Don't** introduce `box-shadow` elevation, blurred glass panels, or rounded pill buttons anywhere in the workspace.
- **Don't** use Drafting Blue (`#2563EB`) for decorative backgrounds or non-interactive badges; keep it tied to actions, active states, and citations.
- **Don't** replace the dark Prussian-slate rail (`#16222F`) with a white sidebar in light mode; the dark-to-light edge contrast is structural.
