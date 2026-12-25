# Design System: Bookify

## Overview

Bookify is a calm, human-interface three-pane document analysis workspace inspired by modern desktop-grade tools (T3 Code, Linear, Craft). It replaces harsh boxy borders and loud blue-accent chrome with neutral zinc/charcoal surfaces, soft rounded geometry (`rounded-lg` controls, `rounded-2xl` floating composer and dialogs, `rounded-full` citation pills), subtle hairline dividers, and generous reading rhythm.

- **Dark Mode:** Matte obsidian rail and viewer well (`#0E0E10`), calm elevated charcoal reading canvas (`#141416`), floating cards/composer (`#1C1C1F`), high-contrast monochrome ink actions (`#EDEDEF` / `#111113`), soft hairline borders (`rgba(255,255,255,0.08)`).
- **Light Mode:** Soft zinc rail and viewer well (`#F4F4F5`), crisp white reading canvas (`#FFFFFF`), high-contrast monochrome ink actions (`#18181B` / `#FAFAFA`), soft hairline borders (`rgba(0,0,0,0.08)`).
- **Evidence Accent (Restrained):** Slate-indigo (`#3B5BDB` light / `#6E8BFF` dark) reserved strictly for active PDF highlights, citation pill hover/focus states, and inline markdown links so prose stays calm and scannable.

## Typography

- **UI & Prose:** `Geist` (`--font-geist-sans`) with optical negative tracking (`-0.005em` body, `-0.015em` headings) and relaxed `1.7` line-height across assistant responses (`max-w-[68ch]`).
- **Code & Tabular Coordinates:** `Geist Mono` (`--font-geist-mono`) strictly for code blocks, page numbers, zoom percentages, and numeric counters (`tabular-nums`).
- **No Uppercase Mono Kickers:** Section labels, headers, form labels, and metadata use calm sentence-case sans labels.

## Layout & Components

- **Left Sidebar (`260px`):** Stacked Folio brand mark (`BookifyLogo` / 6A matching `icon.svg`, `favicon.ico`, and `apple-icon.png`), compact `Upload` & `Import URL` actions, borderless rounded inbox-style library rows with subtle active pill (`bg-sidebar-accent`), 6px semantic status dots, hover two-step delete, and pinned account/quota footer.
- **Center Chat Stream:** Minimal `48px` header with quiet status pill; open centered empty state with no boxy footer strip; right-aligned soft rounded user bubbles (`bg-user-bubble`); open, borderless left-aligned assistant prose with no speaker labels or left accent bars; hover Copy/Retry actions neatly tucked below each message; compact rounded citation pills with floating quote preview popovers (`rounded-xl`, `shadow-popover`).
- **Floating Composer:** Top gradient fade cradling a `rounded-2xl` floating card (`shadow-composer`), starter prompt pills above, borderless action row with paperclip/filename pill on the left and circular `rounded-full` send/stop button on the right.
- **Right Document Panel (`45%`–`560px`):** Matching `48px` header with segmented pill switcher (`PDF` / `Insights`), floating PDF paper card (`rounded-md`, `shadow-paper`) over the recessed well, sleek rounded search bar and bottom toolbar, and calm editorial Insights view with rounded quiz cards.
