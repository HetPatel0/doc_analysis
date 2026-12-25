---
version: 1
slug: "app-page-tsx"
primary_target: "app/page.tsx"
related_targets: []
---

# Surface Brief: Bookify Workspace (`app/page.tsx`)

- **Mode:** Operate
- **Audience & Job:** Researchers and students analyzing dense PDFs, papers, and textbooks alongside citation-grounded AI Q&A.
- **Constraints:** Preserve Bookify brand, Better Auth sign-in/sign-up, guest limits, document upload/URL import/retry/delete lifecycle, insights, and mobile chat/document tabs. Support light and dark modes.

## Direction contract

THESIS: A quiet, human-interface three-pane document workspace modeled after T3 Code and desktop-grade productivity tools — replacing boxy `0px` brutalism, neon-blue chrome, and uppercase mono kickers with calm neutral zinc/obsidian surfaces, soft rounded geometry, open reading prose, and a floating bottom composer.
OWN-WORLD: Neutral obsidian dark mode (`#0E0E10` rail/well, `#141416` canvas, `#1C1C1F` elevated surfaces, `#EDEDEF` ink actions) and soft zinc light mode (`#F4F4F5` rail/well, `#FFFFFF` canvas, `#18181B` ink actions), restrained slate-indigo (`#3B5BDB` / `#6E8BFF`) reserved solely for evidence highlights and citation hover/focus, `Geist` UI/prose with `Geist Mono` only for code and tabular numbers.
STORY: Users land directly in a calm, distraction-free workspace: pick or upload a document from borderless rounded sidebar rows, read open streaming answers with subtle inline citation pills, hover any pill for a floating quote preview, and jump straight to the highlighted excerpt in the floating PDF paper pane.
FIRST VIEWPORT: `260px` neutral sidebar rail (`Bookify` mark, compact Upload / Import URL actions, borderless rounded library rows with status dots, pinned footer), `1fr` chat stream (`48px` minimal header with quiet status pill, open `68ch` prose with no left bars or speaker labels, soft rounded user bubble, floating `rounded-2xl` composer with circular send/stop button), and `45%`–`560px` recessed viewer well with segmented `PDF` / `Insights` switcher and floating shadowed PDF paper card.
FORM: Calm Human-Interface Workspace (user-directed revamp referencing T3 Code; replaces Drafting Vellum & Prussian Rail).
FINISH: verified visually across desktop dark/light, empty state, quote card popover, insights tab, and mobile viewport with lint, typecheck, and e2e tests passing.
