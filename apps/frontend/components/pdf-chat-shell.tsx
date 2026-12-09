"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowUp,
  FileText,
  Link2,
  LoaderCircle,
  LogIn,
  Moon,
  Paperclip,
  Plus,
  Square,
  Sun,
} from "lucide-react";

import { authClient } from "@/lib/auth-client";
import { toErrorMessage } from "@/lib/errors";
import { SUPPORTED_UPLOAD_ACCEPT } from "@/lib/upload";
import { cn } from "@/lib/utils";
import {
  GUEST_CHAT_LIMIT,
  type Citation,
  type DocumentSummary,
} from "@/lib/workspace-types";

import { AuthForm, type AuthMode } from "@/components/auth-form";
import { ChatMessage } from "@/components/chat-message";
import { DocSidebar } from "@/components/doc-sidebar";
import { DocumentPanel } from "@/components/document-panel";
import { PdfDropzone } from "@/components/pdf-dropzone";
import { ScrollArea } from "@/components/scroll-area";
import { UrlImportDialog } from "@/components/url-import-dialog";
import { Textarea } from "@/components/ui/textarea";
import { useChat } from "@/hooks/use-chat";
import { useDocumentLifecycle } from "@/hooks/use-document-lifecycle";
import { useTheme } from "@/hooks/use-theme";
import { useWorkspace } from "@/hooks/use-workspace";

const starterPrompts = [
  "Summarize this document",
  "List the key action items",
  "Explain the main argument",
];

const statusText: Record<DocumentSummary["status"], string> = {
  queued: "Queued",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Failed",
};

export default function PdfChatShell() {
  const sessionQuery = authClient.useSession();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const shouldAutoScrollRef = useRef(true);

  const { theme, toggleTheme } = useTheme();
  const workspace = useWorkspace();

  const [authMode, setAuthMode] = useState<AuthMode>("sign-in");
  const [showAuthForm, setShowAuthForm] = useState(false);
  const [showUrlImport, setShowUrlImport] = useState(false);
  const [deletingDocumentId, setDeletingDocumentId] = useState<string | null>(
    null
  );
  const [viewer, setViewer] = useState<{
    documentId: string | null;
    page: number;
    chunk: number | null;
  }>({ documentId: null, page: 1, chunk: null });
  const [mobileTab, setMobileTab] = useState<"chat" | "document">("chat");

  // Warm the PDF chunk during idle startup so opening the first document never
  // shows a dynamic-import spinner.
  useEffect(() => {
    void import("@/components/pdf-viewer");
  }, []);

  function scrollMessagesToBottom() {
    const viewport = messagesViewportRef.current;
    if (!viewport || !shouldAutoScrollRef.current) {
      return;
    }

    requestAnimationFrame(() => {
      viewport.scrollTop = viewport.scrollHeight;
    });
  }

  const chat = useChat({
    document: workspace.document,
    onStreamUpdate: scrollMessagesToBottom,
    onAfterSend: () => {
      void workspace.refresh().catch(() => undefined);
    },
    onLimitReached: () => setShowAuthForm(true),
  });

  const document = workspace.document;
  const {
    isPreparing,
    uploadProgress,
    retryingDocumentId,
    uploadFile: handleUpload,
    importUrl: handleImportUrl,
    retryDocument: handleRetryDocument,
  } = useDocumentLifecycle({
    document,
    setDocument: workspace.setDocument,
    refreshWorkspace: workspace.refresh,
    onStatusMessage: chat.appendAssistant,
    onGuestLimitReached: () => setShowAuthForm(true),
    onReady: scrollMessagesToBottom,
  });

  const documents = workspace.workspace?.documents ?? [];
  const isAuthenticated = workspace.workspace?.viewer.isAuthenticated ?? false;
  const userEmail = workspace.workspace?.viewer.email ?? null;
  const remainingChats = workspace.workspace?.limits.remainingChats ?? null;
  const limitReached = workspace.workspace?.limits.limitReached ?? false;
  const uploadAllowed = workspace.workspace?.limits.uploadAllowed ?? true;
  const documentReady = document?.status === "ready";

  const canSend =
    Boolean(document?.documentId) &&
    documentReady &&
    Boolean(chat.prompt.trim()) &&
    !chat.isSending &&
    !isPreparing &&
    (!limitReached || isAuthenticated);

  async function loadWorkspace() {
    try {
      await workspace.refresh();
    } catch (error) {
      chat.appendAssistant(
        toErrorMessage(error, "Could not load the workspace.")
      );
    }
  }

  useEffect(() => {
    void loadWorkspace();
    // Better Auth updates its own session atom; this re-syncs app-specific state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionQuery.data?.user?.id]);

  useEffect(() => {
    if (limitReached && !isAuthenticated) {
      setShowAuthForm(true);
    }
  }, [isAuthenticated, limitReached]);

  const activeDocumentId = document?.documentId ?? null;
  const viewerPage = viewer.documentId === activeDocumentId ? viewer.page : 1;
  const viewerChunk =
    viewer.documentId === activeDocumentId ? viewer.chunk : null;

  function setViewerPage(page: number) {
    setViewer({ documentId: activeDocumentId, page, chunk: null });
  }

  function handleCitationClick(citation: Citation) {
    setViewer({
      documentId: activeDocumentId,
      page: citation.page ?? 1,
      chunk: citation.chunk ?? null,
    });
    setMobileTab("document");
  }

  function handleMessagesScroll() {
    const viewport = messagesViewportRef.current;
    if (!viewport) {
      return;
    }

    const distanceFromBottom =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;

    shouldAutoScrollRef.current = distanceFromBottom < 96;
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (file) {
      void handleUpload(file);
    }
  }

  async function handleSignOut() {
    await authClient.signOut();
    workspace.setDocument(null);
    setShowAuthForm(false);
    await loadWorkspace();
  }

  async function handleDelete(documentId: string) {
    if (workspace.isDeleting) {
      return;
    }

    setDeletingDocumentId(documentId);

    try {
      await workspace.deleteDocument(documentId);
      await loadWorkspace();
    } catch (error) {
      chat.appendAssistant(
        toErrorMessage(error, "Could not delete the document.")
      );
    } finally {
      setDeletingDocumentId(null);
    }
  }

  async function handleSelectDocument(documentId: string) {
    if (documentId === document?.documentId) {
      return;
    }

    try {
      await workspace.selectDocument(documentId);
      setMobileTab("document");
    } catch (error) {
      chat.appendAssistant(
        toErrorMessage(error, "Could not switch documents.")
      );
    }
  }

  async function handleAuthenticated() {
    setShowAuthForm(false);
    await loadWorkspace();
  }

  function openAuth(mode: AuthMode) {
    setAuthMode(mode);
    setShowAuthForm(true);
  }

  const uploadDisabled = isPreparing || (!uploadAllowed && !isAuthenticated);
  const isChatEmpty =
    !document &&
    chat.messages.every((message) => message.id === "welcome");
  const showStarters =
    documentReady && chat.messages.every((message) => message.role !== "user");

  const composerHint =
    limitReached && !isAuthenticated
      ? "Guest limit reached — log in to continue"
      : documentReady
        ? chat.isSending
          ? "Streaming response…"
          : "Enter to send · Shift + Enter for a new line"
        : document
          ? "Indexing in progress — questions unlock when ready"
          : "PDF, DOCX, TXT, MD · Guest: 1 file, 3 chats";

  return (
    <main className="app-canvas relative flex h-[100dvh] w-full overflow-hidden">
      <input
        ref={fileInputRef}
        type="file"
        accept={SUPPORTED_UPLOAD_ACCEPT}
        className="hidden"
        onChange={handleFileChange}
      />

      <DocSidebar
        documents={documents}
        activeDocumentId={activeDocumentId}
        deletingDocumentId={deletingDocumentId}
        uploadDisabled={uploadDisabled}
        isUploading={isPreparing}
        remainingChats={remainingChats ?? GUEST_CHAT_LIMIT}
        isAuthenticated={isAuthenticated}
        userEmail={userEmail}
        theme={theme}
        onSelect={(documentId) => void handleSelectDocument(documentId)}
        onDelete={(documentId) => void handleDelete(documentId)}
        onUpload={() => fileInputRef.current?.click()}
        onImport={() => setShowUrlImport(true)}
        onToggleTheme={toggleTheme}
        onSignIn={() => openAuth("sign-in")}
        onSignUp={() => openAuth("sign-up")}
        onSignOut={() => void handleSignOut()}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-sidebar-border bg-sidebar px-3 text-sidebar-foreground xl:hidden">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex size-6 shrink-0 items-center justify-center bg-sidebar-primary font-mono text-[10px] font-semibold text-sidebar-primary-foreground">
              B
            </div>
            {documents.length > 1 ? (
              <select
                value={activeDocumentId ?? ""}
                onChange={(event) =>
                  void handleSelectDocument(event.target.value)
                }
                aria-label="Switch document"
                className="max-w-[170px] truncate border border-sidebar-border bg-white/[0.06] px-2 py-1 text-[11.5px] text-white outline-none"
              >
                {documents.map((doc) => (
                  <option
                    key={doc.documentId}
                    value={doc.documentId}
                    className="bg-sidebar text-white"
                  >
                    {doc.fileName}
                  </option>
                ))}
              </select>
            ) : (
              <p className="truncate text-[13.5px] font-semibold tracking-tight text-white">
                Bookify
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              className="flex size-8 items-center justify-center text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              {theme === "dark" ? (
                <Sun className="size-4" />
              ) : (
                <Moon className="size-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowUrlImport(true)}
              disabled={uploadDisabled}
              aria-label="Import URL"
              className="flex size-8 items-center justify-center text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white disabled:opacity-40"
            >
              <Link2 className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadDisabled}
              aria-label="Add document"
              className="flex size-8 items-center justify-center text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white disabled:opacity-40"
            >
              {isPreparing ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <Plus className="size-4" />
              )}
            </button>
            {isAuthenticated ? (
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="flex h-8 items-center px-2 text-[12px] font-medium text-slate-200 transition-colors hover:bg-white/[0.08] hover:text-white"
              >
                Sign out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAuth("sign-in")}
                className="flex h-7 items-center gap-1.5 bg-sidebar-primary px-2.5 text-[12px] font-medium text-sidebar-primary-foreground"
              >
                <LogIn className="size-3.5" />
                Log in
              </button>
            )}
          </div>
        </div>

        {/* Mobile pane switcher — only shown when a document is active */}
        {document ? (
          <div
            role="tablist"
            aria-label="Workspace view"
            className="flex shrink-0 border-b border-border bg-card md:hidden"
          >
            {(["chat", "document"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                onClick={() => setMobileTab(tab)}
                aria-selected={mobileTab === tab}
                className={cn(
                  "flex h-9 flex-1 items-center justify-center gap-1.5 border-b-2 text-[12px] font-medium transition-colors",
                  mobileTab === tab
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                )}
              >
                <span>{tab === "chat" ? "Chat" : "Document"}</span>
                {tab === "document" ? (
                  <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                    p. {viewerPage}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1">
          <section
            className={cn(
              "min-h-0 min-w-0 flex-1 bg-background md:flex",
              document && "border-r border-border",
              !document || mobileTab === "chat" ? "flex" : "hidden"
            )}
          >
            <PdfDropzone
              onFile={(file) => void handleUpload(file)}
              onInvalid={(message) => chat.appendAssistant(message)}
              disabled={uploadDisabled}
              isUploading={isPreparing}
              progress={uploadProgress}
              className="flex h-full min-h-0 w-full min-w-0 flex-col"
            >
              <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      document?.status === "ready"
                        ? "bg-emerald-500"
                        : document?.status === "failed"
                          ? "bg-destructive"
                          : document
                            ? "animate-pulse bg-amber-500"
                            : "bg-muted-foreground/40"
                    )}
                  />
                  <span
                    title={document?.fileName ?? "Workspace"}
                    className="min-w-0 truncate text-[13.5px] font-semibold tracking-tight text-foreground"
                  >
                    {document ? document.fileName : "Workspace"}
                  </span>
                </div>
                <span
                  className={cn(
                    "shrink-0 border px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] tabular-nums",
                    document?.status === "failed" || document?.stalled
                      ? "border-destructive/30 bg-destructive/10 text-destructive"
                      : "border-border bg-secondary text-muted-foreground"
                  )}
                >
                  {document
                    ? document.stalled
                      ? "Stalled"
                      : `${statusText[document.status]}${
                          document.chunksIndexed
                            ? ` · ${document.chunksIndexed} chunks`
                            : ""
                        } · p. ${viewerPage}`
                    : "Idle"}
                </span>
              </div>

              <ScrollArea
                viewportRef={messagesViewportRef}
                onScroll={handleMessagesScroll}
                className="flex-1"
              >
                {isChatEmpty ? (
                  <div className="flex h-full items-center justify-center px-6 py-10">
                    <div className="flex w-full max-w-[420px] flex-col border border-border bg-card">
                      <div className="flex flex-col gap-4 p-6">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex size-9 items-center justify-center border border-primary/25 bg-accent text-accent-foreground">
                            <FileText className="size-4" />
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {["PDF", "DOCX", "TXT", "MD", "URL"].map((fmt) => (
                              <span
                                key={fmt}
                                className="border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-[0.06em] text-muted-foreground"
                              >
                                {fmt}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <h1 className="text-[16px] font-semibold tracking-tight text-foreground">
                            Start with a document
                          </h1>
                          <p className="text-[12px] leading-5 text-muted-foreground">
                            Drop a file anywhere in this pane or import a web
                            page. Every answer links straight to its source page
                            and chunk.
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            disabled={uploadDisabled}
                            className="inline-flex h-8 w-fit items-center gap-2 bg-primary px-3.5 text-[12px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {isPreparing ? (
                              <LoaderCircle className="size-3.5 animate-spin" />
                            ) : (
                              <FileText className="size-3.5" />
                            )}
                            Choose document
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowUrlImport(true)}
                            disabled={uploadDisabled}
                            className="inline-flex h-8 w-fit items-center gap-2 border border-border bg-background px-3.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Link2 className="size-3.5" />
                            Import URL
                          </button>
                        </div>
                        {!uploadAllowed && !isAuthenticated ? (
                          <p className="text-[12px] leading-5 text-muted-foreground">
                            Guest upload already used.{" "}
                            <button
                              type="button"
                              onClick={() => openAuth("sign-in")}
                              className="font-medium text-primary underline underline-offset-4"
                            >
                              Log in
                            </button>{" "}
                            to add another file.
                          </p>
                        ) : null}
                      </div>

                      <div className="grid grid-cols-2 border-t border-border bg-background/60 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                        <div className="border-r border-border px-4 py-2.5">
                          1. Load source
                        </div>
                        <div className="px-4 py-2.5">
                          2. Verify by page
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-6 py-6">
                    {chat.messages.map((message) => (
                      <ChatMessage
                        key={message.id}
                        message={message}
                        onRetry={(retryPrompt) =>
                          void chat.handleSend(retryPrompt)
                        }
                        onCitationClick={handleCitationClick}
                      />
                    ))}
                  </div>
                )}
              </ScrollArea>

              <div className="shrink-0 border-t border-border bg-background px-5 pb-4 pt-3">
                <div className="mx-auto w-full max-w-[720px]">
                  {showStarters ? (
                    <div className="mb-2.5 flex flex-wrap gap-1.5">
                      {starterPrompts.map((item) => (
                        <button
                          key={item}
                          type="button"
                          onClick={() => chat.setPrompt(item)}
                          className="border border-border bg-card px-2.5 py-1 text-left text-[12px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                        >
                          {item}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <div className="border border-input bg-card transition-colors focus-within:border-primary">
                    <Textarea
                      value={chat.prompt}
                      onChange={(event) => chat.setPrompt(event.target.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key === "Enter" &&
                          !event.shiftKey &&
                          !event.nativeEvent.isComposing
                        ) {
                          event.preventDefault();
                          if (canSend) {
                            void chat.handleSend();
                          }
                        }
                      }}
                      placeholder={
                        documentReady
                          ? "Ask a question grounded in this document…"
                          : document
                            ? "Wait until indexing finishes…"
                            : "Add a document to enable chat"
                      }
                      disabled={
                        !documentReady ||
                        chat.isSending ||
                        (limitReached && !isAuthenticated)
                      }
                      className="max-h-40 min-h-[52px] resize-none border-0 bg-transparent px-3.5 py-3 text-[13.5px] leading-6 focus-visible:ring-0"
                    />

                    <div className="flex items-center gap-2 border-t border-border/70 px-3 py-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={uploadDisabled}
                        aria-label={document ? "Replace document" : "Upload document"}
                        className="flex size-7 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {isPreparing ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <Paperclip className="size-3.5" />
                        )}
                      </button>

                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
                        {document?.fileName ?? "No document loaded"}
                      </span>

                      <button
                        type="button"
                        onClick={
                          chat.isSending
                            ? chat.handleStop
                            : () => void chat.handleSend()
                        }
                        disabled={!chat.isSending && !canSend}
                        aria-label={
                          chat.isSending ? "Stop generating" : "Send message"
                        }
                        className="flex size-8 shrink-0 items-center justify-center bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        {chat.isSending ? (
                          <Square className="size-3" />
                        ) : (
                          <ArrowUp className="size-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  <p className="mt-1.5 px-0.5 font-mono text-[10px] uppercase leading-4 tracking-[0.06em] text-muted-foreground">
                    {composerHint}
                  </p>
                </div>
              </div>
            </PdfDropzone>
          </section>

          {document ? (
            <section
              className={cn(
                "min-h-0 min-w-0 bg-muted md:flex md:w-[45%] md:shrink-0 lg:w-[46%] xl:w-[500px] 2xl:w-[560px]",
                mobileTab === "document" ? "flex flex-1 md:flex-none" : "hidden"
              )}
            >
              <DocumentPanel
                document={document}
                isLoading={workspace.isWorkspaceLoading}
                page={viewerPage}
                onPageChange={setViewerPage}
                chunk={viewerChunk}
                isDeleting={Boolean(
                  document && deletingDocumentId === document.documentId
                )}
                isRetrying={Boolean(
                  document && retryingDocumentId === document.documentId
                )}
                onDelete={
                  document
                    ? () => void handleDelete(document.documentId)
                    : undefined
                }
                onRetry={document ? () => void handleRetryDocument() : undefined}
              />
            </section>
          ) : null}
        </div>
      </div>

      {showAuthForm && !isAuthenticated ? (
        <AuthForm
          mode={authMode}
          onModeChange={setAuthMode}
          onClose={() => setShowAuthForm(false)}
          onAuthenticated={handleAuthenticated}
        />
      ) : null}

      {showUrlImport ? (
        <UrlImportDialog
          onClose={() => setShowUrlImport(false)}
          onImport={handleImportUrl}
        />
      ) : null}
    </main>
  );
}
