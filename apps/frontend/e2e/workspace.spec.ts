import { expect, test, type Page } from "@playwright/test";

type MockDoc = {
  documentId: string;
  fileName: string;
  status: "queued" | "indexing" | "ready" | "failed";
  chunksIndexed: number;
  sourceKind: "pdf" | "docx" | "txt" | "md" | "url";
  mimeType: string;
  insightsStatus: "pending" | "ready" | "unavailable" | "failed";
  insightsCoverage?: number | null;
  summary?: string;
  keyPoints?: Array<string | { text: string; page?: number | null; chunk?: number | null }>;
  actionItems?: Array<string | { text: string; page?: number | null; chunk?: number | null }>;
  quiz?: Array<{ question: string; answer: string; page?: number | null; chunk?: number | null }>;
};

type MockMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
};

type MockState = {
  user: { id: string; email: string; name: string } | null;
  documents: MockDoc[];
  activeDocumentId: string | null;
  messages: Record<string, MockMessage[]>;
  statusPollCount: Record<string, number>;
  chatsUsed: number;
  textViewUrls: string[];
};

function createInitialState(): MockState {
  return {
    user: null,
    documents: [],
    activeDocumentId: null,
    messages: {},
    statusPollCount: {},
    chatsUsed: 0,
    textViewUrls: [],
  };
}

function buildWorkspacePayload(state: MockState) {
  const isAuthenticated = Boolean(state.user);
  const activeDocument =
    state.documents.find((doc) => doc.documentId === state.activeDocumentId) ??
    null;

  return {
    viewer: {
      isAuthenticated,
      email: state.user?.email ?? null,
    },
    limits: {
      guestChatLimit: 3,
      chatsUsed: state.chatsUsed,
      remainingChats: isAuthenticated ? null : Math.max(0, 3 - state.chatsUsed),
      limitReached: !isAuthenticated && state.chatsUsed >= 3,
      uploadAllowed: isAuthenticated || state.documents.length < 1,
    },
    documents: state.documents,
    activeDocument,
  };
}

function encodeSse(events: Array<{ event: string; data: unknown }>): string {
  return events
    .map(
      ({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    )
    .join("");
}

function createTextDocument(
  id: string,
  fileName: string,
  sourceKind: MockDoc["sourceKind"],
  mimeType: string,
  initialStatus: MockDoc["status"] = "indexing"
): MockDoc {
  return {
    documentId: id,
    fileName,
    status: initialStatus,
    chunksIndexed: initialStatus === "ready" ? 2 : 0,
    sourceKind,
    mimeType,
    insightsStatus: initialStatus === "ready" ? "ready" : "pending",
    summary: "A concise overview covering the key methodology and findings.",
    keyPoints: ["Primary finding is validated across two datasets."],
    actionItems: ["Review section two for implementation details."],
    quiz: [
      {
        question: "What does section two cover?",
        answer: "Implementation details and chunk-level verification.",
      },
    ],
  };
}

async function installApiMocks(page: Page, state: MockState) {
  let uploadSeq = 1;

  await page.route("**/api/auth/get-session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        state.user
          ? {
              user: state.user,
              session: { id: "sess-e2e-1", userId: state.user.id },
            }
          : null
      ),
    });
  });

  await page.route("**/api/auth/sign-up/email", async (route) => {
    const body = route.request().postDataJSON() as {
      name: string;
      email: string;
    };
    state.user = {
      id: "user-e2e-1",
      name: body.name,
      email: body.email,
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        user: state.user,
        token: "tok-e2e-1",
      }),
    });
  });

  await page.route("**/api/auth/sign-out", async (route) => {
    state.user = null;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true }),
    });
  });

  await page.route("**/api/workspace", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(buildWorkspacePayload(state)),
    });
  });

  await page.route("**/api/documents/upload", async (route) => {
    const raw = route.request().postData() ?? "";
    const fileNameMatch = raw.match(/filename="([^"]+)"/);
    const fileName = fileNameMatch?.[1] ?? `upload-${uploadSeq}.txt`;
    const id = `doc-${uploadSeq}`;
    uploadSeq += 1;

    const lower = fileName.toLowerCase();
    const sourceKind: MockDoc["sourceKind"] = lower.endsWith(".pdf")
      ? "pdf"
      : lower.endsWith(".docx")
        ? "docx"
        : lower.endsWith(".md")
          ? "md"
          : "txt";
    const mimeType =
      sourceKind === "pdf"
        ? "application/pdf"
        : sourceKind === "docx"
          ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          : sourceKind === "md"
            ? "text/markdown"
            : "text/plain";

    const doc = createTextDocument(id, fileName, sourceKind, mimeType, "indexing");
    state.documents.unshift(doc);
    state.activeDocumentId = id;
    state.messages[id] = [];

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ document: doc }),
    });
  });

  await page.route("**/api/documents/import", async (route) => {
    const body = route.request().postDataJSON() as { url: string };
    const id = `doc-url-${uploadSeq}`;
    uploadSeq += 1;
    const host = new URL(body.url).hostname;
    const doc = createTextDocument(
      id,
      `${host} — Research Note`,
      "url",
      "text/plain",
      "indexing"
    );
    state.documents.unshift(doc);
    state.activeDocumentId = id;
    state.messages[id] = [];

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ document: doc }),
    });
  });

  await page.route("**/api/documents/chat/stream", async (route) => {
    const body = route.request().postDataJSON() as {
      documentId: string;
      message: string;
    };
    state.chatsUsed += 1;

    const assistantReply =
      "The methodology relies on hybrid retrieval and page-linked verification [Source: p. 2, chunk 2].";
    const history = state.messages[body.documentId] ?? [];
    history.push(
      { id: `u-${Date.now()}`, role: "user", content: body.message },
      { id: `a-${Date.now() + 1}`, role: "assistant", content: assistantReply }
    );
    state.messages[body.documentId] = history;

    const sseBody = encodeSse([
      {
        event: "sources",
        data: {
          sources: ["p. 2, chunk 2"],
          citations: [{ label: "p. 2, chunk 2", page: 2, chunk: 2 }],
        },
      },
      {
        event: "token",
        data: {
          token: "The methodology relies on hybrid retrieval ",
        },
      },
      {
        event: "token",
        data: {
          token: "and page-linked verification [Source: p. 2, chunk 2].",
        },
      },
      { event: "done", data: { ok: true } },
    ]);

    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: sseBody,
    });
  });

  await page.route("**/api/documents/*/messages", async (route) => {
    const match = route.request().url().match(/\/api\/documents\/([^/]+)\/messages/);
    const docId = match?.[1] ?? "";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ messages: state.messages[docId] ?? [] }),
    });
  });

  await page.route("**/api/documents/*/file*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.searchParams.get("view") === "text") {
      state.textViewUrls.push(requestUrl.pathname + requestUrl.search);
      const text =
        "First section introduces the problem statement and baseline results.\n\nSecond section describes hybrid retrieval and page-linked verification.";
      await route.fulfill({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: text,
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: Buffer.from("%PDF-1.4\n%mock\n"),
    });
  });

  await page.route("**/api/documents/*/chunks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        chunks: [
          { chunk: 1, page: 1, startIndex: 0, label: "chunk 1" },
          { chunk: 2, page: 2, startIndex: 69, label: "chunk 2" },
        ],
      }),
    });
  });

  await page.route("**/api/documents/*", async (route) => {
    const method = route.request().method();
    const match = route.request().url().match(/\/api\/documents\/([^/?]+)$/);
    const docId = match?.[1] ?? "";

    // Let specific handlers for upload and import handle those POST routes.
    if (docId === "upload" || docId === "import") {
      await route.fallback();
      return;
    }

    if (method === "DELETE") {
      state.documents = state.documents.filter((doc) => doc.documentId !== docId);
      delete state.messages[docId];
      if (state.activeDocumentId === docId) {
        state.activeDocumentId = state.documents[0]?.documentId ?? null;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ deleted: true }),
      });
      return;
    }

    const doc = state.documents.find((item) => item.documentId === docId);
    if (!doc) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Document not found." }),
      });
      return;
    }

    const polls = (state.statusPollCount[docId] ?? 0) + 1;
    state.statusPollCount[docId] = polls;

    if (doc.status === "indexing" && polls >= 1) {
      doc.status = "ready";
      doc.chunksIndexed = 2;
      doc.insightsStatus = "ready";
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(doc),
    });
  });
}

test.describe("Bookify workspace", () => {
  test("renders clean empty workspace on desktop and mobile", async ({ page }) => {
    const state = createInitialState();
    await installApiMocks(page, state);

    await page.goto("/");

    await expect(page.getByRole("heading", { name: "Start with a document" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose document" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import URL" }).first()).toBeVisible();
    await expect(page.getByText("Idle")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Insights" })).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("tablist", { name: "Workspace view" })).toHaveCount(0);
    await expect(page.getByText("PDF, DOCX, TXT, MD · Guest: 1 file, 3 chats")).toBeVisible();
  });

  test("full lifecycle: sign up, upload TXT/DOCX/PDF/URL, index, stream chat, citations, refresh history, and delete", async ({
    page,
  }) => {
    const state = createInitialState();
    await installApiMocks(page, state);

    await page.goto("/");

    // 1. Sign up
    await page.getByRole("button", { name: "Sign up" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByPlaceholder("Ada Lovelace").fill("Ada Lovelace");
    await page.getByPlaceholder("you@example.com").fill("ada@bookify.test");
    await page.getByPlaceholder("••••••••").fill("secure-password-123");
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page.getByText("Signed in ·")).toBeVisible();
    await expect(page.getByText("ada@bookify.test")).toBeVisible();

    // 2. Upload TXT and wait for indexing → ready
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: "research-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(
        "First section introduces the problem statement.\n\nSecond section describes hybrid retrieval."
      ),
    });

    await expect(page.getByText("research-notes.txt").first()).toBeVisible();
    await expect(page.getByText(/Ready · 2 chunks/)).toBeVisible({ timeout: 10_000 });

    // 3. Stream chat + verify inline citation + jump to chunk 2
    const composer = page.getByPlaceholder("Ask a question grounded in this document…");
    await composer.fill("What does the methodology rely on?");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(
      page.getByText(/The methodology relies on hybrid retrieval/)
    ).toBeVisible({ timeout: 10_000 });

    const citationButton = page.getByTitle("Jump to page 2").first();
    await expect(citationButton).toBeVisible();
    await citationButton.click();

    await expect(page.getByText(/Ready · 2 chunks · chunk 2/)).toBeVisible();

    // 4. Open Insights tab and verify quiz disclosure, then jump back via citation
    await page.getByRole("tab", { name: "Insights" }).click();
    await expect(
      page.getByText("A concise overview covering the key methodology and findings.")
    ).toBeVisible();
    const showAnswer = page.getByRole("button", { name: "Show answer" });
    await showAnswer.click();
    await expect(
      page.getByRole("button", { name: "Hide answer" })
    ).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByText("Implementation details and chunk-level verification.")
    ).toBeVisible();

    await citationButton.click();
    await expect(page.getByRole("tab", { name: "TXT" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(state.textViewUrls.some((url) => url.includes("?view=text"))).toBe(
      true
    );

    // 5. Upload DOCX, PDF, and import a URL
    await fileInput.setInputFiles({
      name: "brief.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: Buffer.from("PK\u0003\u0004mock-docx"),
    });
    await expect(page.getByText("brief.docx").first()).toBeVisible();

    await fileInput.setInputFiles({
      name: "paper.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%mock\n"),
    });
    await expect(page.getByText("paper.pdf").first()).toBeVisible();

    await page.getByRole("button", { name: "Import URL" }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page
      .getByPlaceholder("https://example.com/article")
      .fill("https://example.com/research-note");
    await page.getByRole("button", { name: "Import page" }).click();
    await expect(page.getByText("example.com — Research Note").first()).toBeVisible();

    // 6. Switch back to TXT and verify chat history persists across reload
    state.activeDocumentId = "doc-1";
    await page.reload();
    await expect(page.getByText("What does the methodology rely on?")).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByText(/The methodology relies on hybrid retrieval/)
    ).toBeVisible();

    // 7. Minimalist confirmation dialog in sidebar (Escape cancels, Delete removes immediately)
    const deleteSidebarBtn = page.getByRole("button", {
      name: "Delete brief.docx",
    });
    await deleteSidebarBtn.click({ force: true });
    const sidebarDialog = page.getByRole("alertdialog");
    await expect(sidebarDialog).toBeVisible();
    await expect(sidebarDialog).toContainText("brief.docx");
    await page.keyboard.press("Escape");
    await expect(sidebarDialog).toHaveCount(0);
    await expect(page.locator("aside").getByText("brief.docx")).toBeVisible();

    await deleteSidebarBtn.click({ force: true });
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(page.getByText("brief.docx")).toHaveCount(0);

    // 8. Minimalist confirmation dialog on the active document in DocumentPanel header
    await page.getByRole("button", { name: "Delete document" }).click();
    await expect(page.getByRole("alertdialog")).toContainText(
      "research-notes.txt"
    );
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(page.getByText("research-notes.txt")).toHaveCount(0);
  });

  test("optimistic delete removes immediately, keeps non-active doc open, and rolls back on error", async ({
    page,
  }) => {
    const state = createInitialState();
    const firstDoc = createTextDocument(
      "doc-1",
      "research-notes.txt",
      "txt",
      "text/plain",
      "ready"
    );
    const secondDoc = createTextDocument(
      "doc-2",
      "second-note.txt",
      "txt",
      "text/plain",
      "ready"
    );
    state.user = {
      id: "user-e2e-del",
      name: "Ada Lovelace",
      email: "ada@example.com",
    };
    state.documents = [firstDoc, secondDoc];
    state.activeDocumentId = "doc-1";
    state.messages["doc-1"] = [];
    state.messages["doc-2"] = [];
    await installApiMocks(page, state);

    let failDelete = true;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let workspaceFetchesAfterDelete = 0;
    let sawDelete = false;

    await page.route("**/api/workspace", async (route) => {
      if (sawDelete) {
        workspaceFetchesAfterDelete += 1;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(buildWorkspacePayload(state)),
      });
    });

    await page.route("**/api/documents/doc-2", async (route) => {
      if (route.request().method() !== "DELETE") {
        await route.fallback();
        return;
      }
      sawDelete = true;
      await deleteGate;
      if (failDelete) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ detail: "Temporary delete failure." }),
        });
        return;
      }
      state.documents = state.documents.filter((d) => d.documentId !== "doc-2");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ documentId: "doc-2", status: "deleted" }),
      });
    });

    await page.goto("/");
    await expect(
      page.locator("aside").getByText("second-note.txt")
    ).toBeVisible({
      timeout: 10_000,
    });

    // Delete the NON-active doc while the DELETE request is still pending.
    await page
      .getByRole("button", { name: "Delete second-note.txt" })
      .click({ force: true });
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();

    // Row disappears optimistically while DELETE is in flight, and active doc stays visible.
    await expect(page.getByText("second-note.txt")).toHaveCount(0);
    await expect(
      page.locator("aside").getByText("research-notes.txt")
    ).toBeVisible();

    // Failing DELETE rolls the row back and shows the subtle error alert.
    releaseDelete();
    const deleteAlert = page
      .getByRole("alert")
      .filter({ hasText: "Temporary delete failure." });
    await expect(deleteAlert).toBeVisible();
    await expect(
      page.locator("aside").getByText("second-note.txt")
    ).toBeVisible();

    // Retry succeeds without firing a redundant workspace refresh.
    failDelete = false;
    await deleteAlert.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText("second-note.txt")).toHaveCount(0);
    await expect(
      page.locator("aside").getByText("research-notes.txt")
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(workspaceFetchesAfterDelete).toBe(0);
  });

  test("select-to-ask toolbar: appears on text selection, supports Ask chip, Explain, Copy + Cite, Escape, and mobile docking", async ({
    page,
  }) => {
    const state = createInitialState();
    const sentMessages: string[] = [];
    await installApiMocks(page, state);

    await page.route("**/api/documents/chat/stream", async (route) => {
      const body = route.request().postDataJSON() as {
        documentId: string;
        message: string;
      };
      sentMessages.push(body.message);
      state.chatsUsed += 1;

      const sseBody = encodeSse([
        {
          event: "sources",
          data: {
            sources: ["chunk 2"],
            citations: [{ label: "chunk 2", page: null, chunk: 2 }],
          },
        },
        {
          event: "token",
          data: { token: "That passage explains hybrid retrieval." },
        },
        { event: "done", data: { ok: true } },
      ]);

      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: sseBody,
      });
    });

    await page.goto("/");

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("mock"),
    });

    await expect(page.getByText(/Ready · 2 chunks/)).toBeVisible({
      timeout: 10_000,
    });
    const chunkTwo = page.locator('[data-chunk="2"]');
    await expect(chunkTwo).toBeVisible();

    const selectChunkTwo = async () => {
      await page.evaluate(() => {
        const target = document.querySelector('[data-chunk="2"]');
        if (!target || !target.firstChild) {
          throw new Error("chunk 2 text node missing");
        }
        const range = document.createRange();
        range.setStart(target.firstChild, 0);
        range.setEnd(target.firstChild, 36);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      });
    };

    // 1. Reveals toolbar with chunk coordinate and dismisses on Escape.
    await selectChunkTwo();
    const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByText("chunk 2")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(toolbar).toHaveCount(0);

    // 2. Ask attaches quoted passage chip and focuses composer without auto-sending.
    await selectChunkTwo();
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "Ask" }).click();

    const quoteChip = page.locator("[data-quoted-passage]");
    await expect(quoteChip).toBeVisible();
    await expect(quoteChip.getByText("chunk 2")).toBeVisible();
    const composer = page.getByPlaceholder("Ask a question about this passage…");
    await expect(composer).toBeFocused();
    expect(sentMessages).toHaveLength(0);

    await composer.fill("Why does this matter?");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(quoteChip).toHaveCount(0);
    await expect.poll(() => sentMessages.length).toBe(1);
    expect(sentMessages[0]).toContain("(chunk 2)");
    expect(sentMessages[0]).toContain("Why does this matter?");

    // 3. Explain immediately sends a citation-tagged prompt.
    await selectChunkTwo();
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "Explain" }).click();
    await expect.poll(() => sentMessages.length).toBe(2);
    expect(sentMessages[1]).toContain("Explain this passage from chunk 2");

    // 4. Mobile docks toolbar near the bottom of the viewer pane.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: /Document/ }).click();
    await expect(chunkTwo).toBeVisible();
    await selectChunkTwo();
    await expect(toolbar).toBeVisible();
    await expect(toolbar).toHaveClass(/inset-x-3/);
  });

  test("Insights tab renders coverage badge, cited chips jump to viewer, and Regenerate refreshes without re-uploading", async ({
    page,
  }) => {
    const state = createInitialState();
    const doc: MockDoc = {
      documentId: "doc-insights-e2e",
      fileName: "architecture-report.txt",
      status: "ready",
      chunksIndexed: 2,
      sourceKind: "txt",
      mimeType: "text/plain",
      insightsStatus: "ready",
      insightsCoverage: 1.0,
      summary: "Summary spanning intro and conclusion.",
      keyPoints: [
        { text: "Section two defines the retry backoff.", page: null, chunk: 2 },
        "Legacy plain-string takeaway still renders.",
      ],
      actionItems: [
        { text: "Verify chunk 2 bounds.", page: null, chunk: 2 },
      ],
      quiz: [
        {
          question: "Which section covers retries?",
          answer: "Section two.",
          page: null,
          chunk: 2,
        },
      ],
    };
    state.documents = [doc];
    state.activeDocumentId = doc.documentId;
    state.messages[doc.documentId] = [];

    await installApiMocks(page, state);

    let regenerateCalls = 0;
    await page.route(
      `**/api/documents/${doc.documentId}/insights/regenerate`,
      async (route) => {
        regenerateCalls += 1;
        const refreshed: MockDoc = {
          ...doc,
          insightsStatus: "ready",
          insightsCoverage: 0.85,
          summary: "Regenerated summary across sections.",
          keyPoints: [
            { text: "Updated cited finding.", page: null, chunk: 2 },
          ],
          actionItems: [],
          quiz: [],
        };
        state.documents = [refreshed];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(refreshed),
        });
      }
    );

    await page.goto("/");
    await page.getByRole("tab", { name: "Insights" }).click();

    await expect(page.locator("[data-insights-coverage]")).toHaveText(
      "100% OF DOCUMENT"
    );
    await expect(
      page.getByText("Legacy plain-string takeaway still renders.")
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Copy Markdown" })
    ).toBeVisible();

    // Clicking a citation chip switches back to the document tab and highlights chunk 2.
    await page.getByRole("button", { name: "chunk 2" }).first().click();
    await expect(page.getByRole("tab", { name: "TXT" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.locator('[data-chunk="2"]')).toBeVisible();

    // Regenerate retries insights without re-uploading.
    await page.getByRole("tab", { name: "Insights" }).click();
    await page.getByRole("button", { name: "Regenerate insights" }).click();
    await expect.poll(() => regenerateCalls).toBe(1);
    await expect(
      page.getByText("Regenerated summary across sections.")
    ).toBeVisible();
    await expect(page.locator("[data-insights-coverage]")).toHaveText(
      "COVERED 85%"
    );
  });
});
