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

function createTwoPagePdf(): Buffer {
  const page1Stream = [
    "BT",
    "/F1 14 Tf",
    "50 720 Td",
    `(${escapePdfText("Introduction to retrieval quality.")}) Tj`,
    "ET",
  ].join("\n");

  const page2Stream = [
    "BT",
    "/F1 14 Tf",
    "50 720 Td",
    `(${escapePdfText("The refund window is 14 days for all plans.")}) Tj`,
    "ET",
  ].join("\n");

  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(page1Stream, "latin1")} >>\nstream\n${page1Stream}\nendstream`,
    `<< /Length ${Buffer.byteLength(page2Stream, "latin1")} >>\nstream\n${page2Stream}\nendstream`,
  ]);
}

async function installMocks(page: Page, messages: unknown[]) {
  const doc = {
    documentId: "doc-f02-1",
    fileName: "billing-policy.pdf",
    status: "ready",
    chunksIndexed: 2,
    chatsUsed: 2,
    createdAt: new Date().toISOString(),
    sourceKind: "pdf",
    mimeType: "application/pdf",
    insightsStatus: "ready",
    summary: "Billing policy summary.",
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
          chatsUsed: 2,
          remainingChats: 1,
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
      body: JSON.stringify({ messages }),
    });
  });

  await page.route("**/api/documents/*/file*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: createTwoPagePdf(),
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

test.describe("F02 citation hover quote cards & persisted metadata", () => {
  test("shows flat Drafting Vellum quote card on hover/focus for persisted inline and footer chips, supports Jump & highlight and Copy quote", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const snippet = "The refund window is 14 days for all plans.";

    await installMocks(page, [
      { id: "u-1", role: "user", content: "What is the refund window?" },
      {
        id: "a-1",
        role: "assistant",
        content: "You have two weeks to request a refund [p. 2].",
        citations: [
          {
            label: "p. 2, chunk 2",
            page: 2,
            chunk: 2,
            snippet,
          },
        ],
      },
      { id: "u-2", role: "user", content: "Legacy question?" },
      {
        id: "a-2",
        role: "assistant",
        content: "Legacy answer without persisted citations.\n\nSources: p. 1",
        citations: [],
      },
    ]);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    // 1. Inline [p. 2] chip opens quote card on hover
    const inlineChip = page.getByTitle("Jump to page 2").first();
    await expect(inlineChip).toBeVisible();
    await inlineChip.hover();

    const quoteCard = page.locator("[data-citation-quote-card]");
    await expect(quoteCard).toBeVisible({ timeout: 2000 });
    await expect(quoteCard).toContainText("EXACT EXCERPT · PAGE 2, CHUNK 2");
    await expect(quoteCard).toContainText(snippet);

    // Drafting Vellum geometry: 0px radius, no shadow
    const cardStyle = await quoteCard.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        borderRadius: style.borderRadius,
        boxShadow: style.boxShadow,
      };
    });
    expect(cardStyle.borderRadius).toBe("0px");
    expect(cardStyle.boxShadow).toBe("none");

    // 2. Copy quote writes formatted citation string to clipboard
    await quoteCard.getByRole("button", { name: "Copy quote" }).click();
    await expect(quoteCard.getByRole("button", { name: "Copied" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(`"${snippet}" (billing-policy.pdf, p. 2)`);

    // 3. Escape closes the card
    await page.keyboard.press("Escape");
    await expect(quoteCard).toHaveCount(0);

    // 4. Footer chip opens quote card on keyboard focus and Jump & highlight navigates + highlights PDF
    const footerChip = page.getByTitle("Jump to page 2").nth(1);
    await footerChip.focus();
    await expect(quoteCard).toBeVisible();

    await quoteCard.getByRole("button", { name: "Jump & highlight" }).click();
    await expect(page.getByLabel("Page number")).toHaveValue("2");
    await expect(
      page.locator('.textLayer mark[data-pdf-hit="citation"]')
    ).toContainText(/refund window/i);

    // 5. Legacy message chip (no snippet) renders without popover
    const legacyChip = page.getByTitle("Jump to page 1").first();
    await legacyChip.hover();
    await page.waitForTimeout(250);
    await expect(page.locator("[data-citation-quote-card]")).toHaveCount(0);
  });
});
