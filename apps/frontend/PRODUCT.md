# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Researchers and students analyzing dense PDFs, academic papers, and textbooks, as well as first-time guest visitors evaluating a document before signing in.

## Product Purpose

Bookify lets users upload a PDF (or supported document / URL) and interrogate its contents through a conversational Q&A stream paired with a synchronized document viewer and structured document insights. Success means finding accurate, verified answers quickly without losing context in the original source.

## Positioning

Verifiable, citation-grounded reading side-by-side with the source document: answers link directly to the exact page and chunk in the viewer so readers can verify every claim in place.

## Operating Context

A split-pane study and analysis workspace combining a document library sidebar, a streaming chat and insights panel, and an interactive PDF/text viewer with page and chunk navigation. Must work cleanly across desktop split view and mobile tab switching (`chat` / `document`), in both light and dark themes.

## Capabilities and Constraints

- Preserve the Bookify brand name, Better Auth sign-in/sign-up flows, guest chat limits, Neon Postgres + Drizzle workspace persistence, and FastAPI/LangChain SSE backend integration.
- Core workflows: file upload with progress, URL import, document indexing lifecycle (`queued`, `indexing`, `ready`, `failed`) with retry and deletion, starter prompts, streaming markdown responses with clickable page/chunk citations, and document insights.
- Target scope: full visual redesign of `apps/frontend` while preserving all existing functional flows and API contracts.

## Brand Commitments

- Product name: **Bookify**.

## Product Principles

1. **Source truth first:** Keep AI responses visibly anchored to navigable page and chunk citations in the source document.
2. **Calm, focused reading:** Favor legibility, clear hierarchy, and low visual noise for long study sessions with dense texts.
3. **Zero-friction entry:** Let guests upload and ask questions immediately with transparent, respectful sign-in prompts when limits are reached.
4. **Explicit, recoverable states:** Make upload progress, indexing status, streaming output, and error recovery clear without disrupting the workspace.
