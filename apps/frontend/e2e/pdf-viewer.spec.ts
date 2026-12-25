import { expect, test, type Page } from "@playwright/test";

function escapePdfText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function buildPdfFromObjects(objects: string[]): Buffer {
  let body = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
  const offsets: number[] = [0];

  objects.forEach((content, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${content}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }

  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  body += `startxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function createSampleTwoPagePdf(): Buffer {
  const page1Stream = [
    "BT",
    "/F1 14 Tf",
    "50 720 Td",
    `(${escapePdfText("Hybrid retrieval improves efficiency in")}) Tj`,
    "0 -20 Td",
    `(${escapePdfText("shared-")}) Tj`,
    "0 -20 Td",
    `(${escapePdfText("workspaces.")}) Tj`,
    "0 -64 Td",
    `(${escapePdfText("Go to page 2")}) Tj`,
    "0 -40 Td",
    `(${escapePdfText("External specification")}) Tj`,
    "ET",
  ].join("\n");

  const page2Stream = [
    "BT",
    "/F1 14 Tf",
    "50 720 Td",
    `(${escapePdfText("Verification evidence uses reciprocal rank fusion.")}) Tj`,
    "0 -22 Td",
    `(${escapePdfText("Efficiency checked on page two.")}) Tj`,
    "ET",
  ].join("\n");

  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R /Annots [8 0 R 9 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(page1Stream, "latin1")} >>\nstream\n${page1Stream}\nendstream`,
    `<< /Length ${Buffer.byteLength(page2Stream, "latin1")} >>\nstream\n${page2Stream}\nendstream`,
    "<< /Type /Annot /Subtype /Link /Rect [50 610 220 632] /Border [0 0 0] /Dest [4 0 R /Fit] >>",
    "<< /Type /Annot /Subtype /Link /Rect [50 570 250 592] /Border [0 0 0] /A << /Type /Action /S /URI /URI (https://example.com/spec) >> >>",
  ]);
}

function createEmptyScannedPdf(): Buffer {
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ]);
}

async function installPdfMocks(
  page: Page,
  pdfBytes: Buffer,
  options?: { citationSnippet?: string | null; fileName?: string }
) {
  const fileName = options?.fileName ?? "evidence-paper.pdf";
  const doc = {
    documentId: "doc-pdf-1",
    fileName,
    status: "ready",
    chunksIndexed: 2,
    chatsUsed: 1,
    createdAt: new Date().toISOString(),
    sourceKind: "pdf",
    mimeType: "application/pdf",
    insightsStatus: "ready",
    summary: "Summary ready.",
  };

  await page.route("**/api/auth/get-session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(null),
    });
  });

  await page.route("**/api/workspace", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        viewer: { isAuthenticated: false, email: null },
        limits: {
          maxChats: 3,
          chatsUsed: 1,
          remainingChats: 2,
          uploadCount: 1,
          uploadAllowed: false,
          limitReached: false,
        },
        activeDocument: doc,
        documents: [doc],
      }),
    });
  });

  await page.route("**/api/documents/*/messages", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        messages: [
          { id: "u-1", role: "user", content: "What method is verified?" },
          {
            id: "a-1",
            role: "assistant",
            content:
              "Verification evidence uses reciprocal rank fusion [Source: p. 2, chunk 2].",
          },
        ],
      }),
    });
  });

  await page.route("**/api/documents/chat/stream", async (route) => {
    const citation: { label: string; page: number; chunk: number; snippet?: string } = {
      label: "p. 2, chunk 2",
      page: 2,
      chunk: 2,
    };
    if (options?.citationSnippet) {
      citation.snippet = options.citationSnippet;
    }

    const sse = [
      `event: sources\ndata: ${JSON.stringify({
        sources: ["p. 2, chunk 2"],
        citations: [citation],
      })}\n\n`,
      `event: token\ndata: ${JSON.stringify({
        token: "Evidence relies on reciprocal rank fusion [Source: p. 2, chunk 2].",
      })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ ok: true })}\n\n`,
    ].join("");

    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: sse,
    });
  });

  await page.route("**/api/documents/*/file*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: pdfBytes,
    });
  });

  await page.route("**/api/documents/*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(doc),
    });
  });
}

test.describe("F01 PDF text layer, search & citation highlighting", () => {
  test("renders aligned text/annotation layers, supports scoped search, links, citations, keyboard nav, and dark/mobile layout", async ({
    page,
  }) => {
    const pdfBytes = createSampleTwoPagePdf();
    await installPdfMocks(page, pdfBytes, {
      citationSnippet: "reciprocal rank fusion",
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    // 1. Text layer renders with selectable text
    const textLayer = page.locator(".react-pdf__Page .textLayer");
    await expect(textLayer).toContainText("Hybrid retrieval improves efficiency");
    await expect(page.getByLabel("Page number")).toHaveValue("1");

    // 2. Canvas & text layer bounding boxes align across zoom levels
    for (const targetZoom of ["60%", "100%", "140%", "200%"]) {
      if (targetZoom === "60%") {
        await page.getByRole("button", { name: "Zoom out" }).click();
        await page.getByRole("button", { name: "Zoom out" }).click();
      } else if (targetZoom === "100%") {
        await page.getByRole("button", { name: "Reset zoom" }).click();
      } else if (targetZoom === "140%") {
        await page.getByRole("button", { name: "Zoom in" }).click();
        await page.getByRole("button", { name: "Zoom in" }).click();
      } else {
        await page.getByRole("button", { name: "Zoom in" }).click();
        await page.getByRole("button", { name: "Zoom in" }).click();
        await page.getByRole("button", { name: "Zoom in" }).click();
      }

      await expect(page.getByRole("button", { name: "Reset zoom" })).toHaveText(
        targetZoom
      );
      await expect(textLayer).toBeVisible();

      const drift = await page.evaluate(() => {
        const canvas = document.querySelector(".react-pdf__Page__canvas");
        const layer = document.querySelector(".react-pdf__Page .textLayer");
        if (!canvas || !layer) {
          return 999;
        }
        const c = canvas.getBoundingClientRect();
        const t = layer.getBoundingClientRect();
        return Math.max(
          Math.abs(c.left - t.left),
          Math.abs(c.top - t.top),
          Math.abs(c.width - t.width),
          Math.abs(c.height - t.height)
        );
      });
      expect(drift).toBeLessThanOrEqual(2);
    }
    await page.getByRole("button", { name: "Reset zoom" }).click();

    // 3. Annotation layer: external link safety + internal TOC jump
    const externalLink = page.locator(
      '.react-pdf__Page .annotationLayer a[href="https://example.com/spec"]'
    );
    await expect(externalLink).toHaveAttribute("target", "_blank");
    const rel = (await externalLink.getAttribute("rel")) ?? "";
    expect(rel).toContain("noopener");
    expect(rel).toContain("noreferrer");

    const internalLink = page.locator(
      ".react-pdf__Page .annotationLayer .linkAnnotation a"
    ).first();
    await internalLink.click();
    await expect(page.getByLabel("Page number")).toHaveValue("2");
    await expect(textLayer).toContainText("reciprocal rank fusion");

    // 4. Keyboard navigation works outside inputs, never inside chat composer
    await page.locator("[data-pdf-page-frame]").click();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByLabel("Page number")).toHaveValue("1");

    const composer = page.getByPlaceholder(
      "Ask a question grounded in this document…"
    );
    await composer.click();
    await composer.fill("What relies on fusion?");
    await page.keyboard.press("ArrowRight");
    await expect(page.getByLabel("Page number")).toHaveValue("1");

    // Scoped Ctrl+F inside chat composer must NOT open PDF find bar
    await page.keyboard.press("Control+f");
    await expect(page.getByRole("search", { name: "Search inside PDF" })).toHaveCount(0);

    // 5. Citation click WITH snippet jumps to page 2, highlights, and survives zoom
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(
      page.getByText(/Evidence relies on reciprocal rank fusion/)
    ).toBeVisible({ timeout: 10_000 });

    const citationChip = page.getByTitle("Jump to page 2").last();
    await citationChip.click();
    await expect(page.getByLabel("Page number")).toHaveValue("2");
    const citationMark = page.locator('.textLayer mark[data-pdf-hit="citation"]');
    await expect(citationMark).toContainText(/reciprocal rank fusion/i);

    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect(citationMark).toContainText(/reciprocal rank fusion/i);
    await page.getByRole("button", { name: "Reset zoom" }).click();

    // Verify subtle inline hit marks have visible tint and no shadow
    const hitStyle = await citationMark.first().evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        borderRadius: style.borderRadius,
        boxShadow: style.boxShadow,
        backgroundColor: style.backgroundColor,
      };
    });
    expect(hitStyle.boxShadow).toBe("none");
    expect(hitStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

    // 6. Discoverable "Find in PDF" header trigger + scoped Ctrl+F inside PDF viewer
    const findTrigger = page.getByRole("button", { name: "Find in PDF" });
    await expect(findTrigger).toBeVisible();
    await expect(findTrigger).toContainText("Find in PDF");
    await expect(findTrigger).toHaveAttribute("aria-pressed", "false");

    await page.locator("[data-pdf-page-frame]").click();
    await page.keyboard.press("Control+f");
    const searchInput = page.getByRole("textbox", { name: "Search text in PDF" });
    await expect(searchInput).toBeFocused();
    await expect(findTrigger).toHaveAttribute("aria-pressed", "true");

    await searchInput.fill("efficiency");
    const counter = page.locator("[data-pdf-search-count]");
    await expect(counter).toHaveText("1 / 2");
    await expect(page.getByLabel("Page number")).toHaveValue("1");
    await expect(
      page.locator('.textLayer mark[data-pdf-hit="search-active"]')
    ).toHaveCount(1);

    await searchInput.press("Enter");
    await expect(counter).toHaveText("2 / 2");
    await expect(page.getByLabel("Page number")).toHaveValue("2");

    await searchInput.press("Shift+Enter");
    await expect(counter).toHaveText("1 / 2");
    await expect(page.getByLabel("Page number")).toHaveValue("1");

    // Hyphenated wrap search (`shared-\nworkspaces` -> `sharedworkspaces`)
    await searchInput.fill("sharedworkspaces");
    await expect(counter).toHaveText("1 / 1");
    await expect(
      page.locator('.textLayer mark[data-pdf-hit="search-active"]')
    ).toHaveCount(2);

    // Missing term shows 0 / 0 without crashing
    await searchInput.fill("nonexistenttermxyz");
    await expect(counter).toHaveText("0 / 0");

    // Dark mode keeps search chrome dark & highlight visible against white paper
    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await searchInput.fill("efficiency");
    await expect(counter).toHaveText("1 / 2");
    const darkHitBg = await page
      .locator('.textLayer mark[data-pdf-hit="search-active"]')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(darkHitBg).not.toBe("rgba(0, 0, 0, 0)");

    // Close with Escape clears marks
    await searchInput.press("Escape");
    await expect(page.getByRole("search", { name: "Search inside PDF" })).toHaveCount(0);
    await expect(page.locator(".textLayer mark[data-pdf-hit]")).toHaveCount(0);

    // 7. Mobile viewport (390x844): header trigger + search strip fit without overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: /Document/ }).click();
    const mobileFindTrigger = page.getByRole("button", { name: "Find in PDF" });
    await expect(mobileFindTrigger).toBeVisible();
    await mobileFindTrigger.click();
    await expect(
      page.getByRole("search", { name: "Search inside PDF" })
    ).toBeVisible();

    const mobileOverflow = await page.evaluate(() => {
      const searchBar = document.querySelector('[aria-label="Search inside PDF"]');
      const header = document
        .querySelector('[aria-label="Document view"]')
        ?.closest("div.flex.h-12");
      const searchOverflow = searchBar
        ? searchBar.scrollWidth - searchBar.clientWidth
        : 999;
      const headerOverflow = header
        ? header.scrollWidth - header.clientWidth
        : 999;
      return Math.max(searchOverflow, headerOverflow);
    });
    expect(mobileOverflow).toBeLessThanOrEqual(1);
  });

  test("degrades gracefully on scanned/empty PDFs and pulses frame on snippet-less citations", async ({
    page,
  }) => {
    const emptyPdf = createEmptyScannedPdf();
    await installPdfMocks(page, emptyPdf, { fileName: "scanned.pdf" });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // Wait for page frame to render without crashing
    const frame = page.locator("[data-pdf-page-frame]");
    await expect(frame).toBeVisible();

    // Citation click without snippet triggers Drafting Blue frame pulse (no error)
    await page.getByTitle("Jump to page 2").first().click();
    await expect(frame).toHaveAttribute("data-citation-pulse", "true");

    // Search reports 0 / 0 without error banner
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await page
      .getByRole("textbox", { name: "Search text in PDF" })
      .fill("anything");
    await expect(page.locator("[data-pdf-search-count]")).toHaveText("0 / 0");
    await expect(page.getByText("Could not render the PDF")).toHaveCount(0);
  });
});
