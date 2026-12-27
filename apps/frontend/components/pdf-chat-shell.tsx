"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  AlertCircle,
  Link2,
  LoaderCircle,
  LogIn,
  Moon,
  Plus,
  Sun,
  X,
} from "lucide-react";

import { BookifyLogo } from "@/components/bookify-logo";

import { authClient } from "@/lib/auth-client";
import { toErrorMessage } from "@/lib/errors";
import { prefetchPdf } from "@/lib/pdf-cache";
import { SUPPORTED_UPLOAD_ACCEPT } from "@/lib/upload";
import { cn } from "@/lib/utils";
import {
  GUEST_CHAT_LIMIT,
  isPdfDocument,
  type Citation,
} from "@/lib/workspace-types";

import { AuthForm, type AuthMode } from "@/components/auth-form";
import { ChatPanel } from "@/components/chat-panel";
import { DeleteDocumentDialog } from "@/components/delete-document-dialog";
import { DocSidebar } from "@/components/doc-sidebar";
import { DocumentPanel } from "@/components/document-panel";
import {
  formatExplainPrompt,
  formatQuotedQuestion,
  type PassageSelection,
} from "@/components/selection-toolbar";
import { UrlImportDialog } from "@/components/url-import-dialog";
import { useChat } from "@/hooks/use-chat";
import { useDocumentLifecycle } from "@/hooks/use-document-lifecycle";
import { useTheme } from "@/hooks/use-theme";
import { useWorkspace } from "@/hooks/use-workspace";

export default function PdfChatShell() {
  const sessionQuery = authClient.useSession();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const shouldAutoScrollRef = useRef(true);

  const { theme, toggleTheme } = useTheme();
  const workspace = useWorkspace();

  const [authMode, setAuthMode] = useState<AuthMode>("sign-in");
  const [showAuthForm, setShowAuthForm] = useState(false);
  const [showUrlImport, setShowUrlImport] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    documentId: string;
    fileName: string;
  } | null>(null);
  const [deleteError, setDeleteError] = useState<{
    documentId: string;
    fileName: string;
    message: string;
  } | null>(null);
  const [viewer, setViewer] = useState<{
    documentId: string | null;
    page: number;
    chunk: number | null;
    highlightText: string | null;
    highlightNonce: number;
  }>({
    documentId: null,
    page: 1,
    chunk: null,
    highlightText: null,
    highlightNonce: 0,
  });
  const [panelTab, setPanelTab] = useState<"document" | "insights">("document");
  const [mobileTab, setMobileTab] = useState<"chat" | "document">("chat");
  const [quotedPassage, setQuotedPassage] = useState<{
    documentId: string;
    selection: PassageSelection;
  } | null>(null);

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
    uploadPhase,
    uploadingFileName,
    uploadProgress,
    retryingDocumentId,
    regeneratingInsightsDocumentId,
    uploadFile: handleUpload,
    importUrl: handleImportUrl,
    retryDocument: handleRetryDocument,
    regenerateInsights: handleRegenerateInsights,
  } = useDocumentLifecycle({
    document,
    setDocument: workspace.setDocument,
    refreshWorkspace: workspace.refresh,
    isDocumentDeleted: workspace.isDocumentDeleted,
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
  const viewerHighlightText =
    viewer.documentId === activeDocumentId ? viewer.highlightText : null;
  const viewerHighlightNonce =
    viewer.documentId === activeDocumentId ? viewer.highlightNonce : 0;
  const activeQuotedPassage =
    quotedPassage && quotedPassage.documentId === activeDocumentId
      ? quotedPassage.selection
      : null;

  const selectionAiDisabledReason = !documentReady
    ? document?.status === "failed"
      ? "Indexing failed — retry to unlock AI actions"
      : document?.stalled
        ? "Indexing stalled — retry to unlock AI actions"
        : "Available once indexing finishes"
    : limitReached && !isAuthenticated
      ? "Guest chat limit reached — log in to continue"
      : chat.isSending
        ? "Wait for the current response to finish"
        : null;

  function handleExplainSelection(selection: PassageSelection) {
    if (!activeDocumentId || selectionAiDisabledReason) {
      return;
    }
    setQuotedPassage(null);
    setMobileTab("chat");
    shouldAutoScrollRef.current = true;
    void chat.handleSend(formatExplainPrompt(selection));
  }

  function handleAskSelection(selection: PassageSelection) {
    if (!activeDocumentId || selectionAiDisabledReason) {
      return;
    }
    setQuotedPassage({ documentId: activeDocumentId, selection });
    setMobileTab("chat");
    requestAnimationFrame(() => {
      composerTextareaRef.current?.focus();
    });
  }

  function handleComposerSend() {
    if (activeQuotedPassage) {
      const composed = formatQuotedQuestion(activeQuotedPassage, chat.prompt);
      setQuotedPassage(null);
      shouldAutoScrollRef.current = true;
      void chat.handleSend(composed);
      return;
    }
    void chat.handleSend();
  }

  function setViewerPage(page: number) {
    setViewer({
      documentId: activeDocumentId,
      page,
      chunk: null,
      highlightText: null,
      highlightNonce: 0,
    });
  }

  function clampViewerPage(page: number) {
    setViewer((current) =>
      current.documentId === activeDocumentId ? { ...current, page } : current
    );
  }

  function handleCitationClick(citation: Citation) {
    setViewer((current) => ({
      documentId: activeDocumentId,
      page: citation.page ?? 1,
      chunk: citation.chunk ?? null,
      highlightText: citation.snippet?.trim() || null,
      highlightNonce:
        current.documentId === activeDocumentId
          ? current.highlightNonce + 1
          : 1,
    }));
    setPanelTab("document");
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

  function requestDelete(documentId: string) {
    const target =
      documents.find((item) => item.documentId === documentId) ??
      (document?.documentId === documentId ? document : null);
    if (!target) {
      return;
    }
    setPendingDelete({
      documentId: target.documentId,
      fileName: target.fileName,
    });
  }

  async function executeDelete(documentId: string, fileName: string) {
    setPendingDelete(null);
    setDeleteError((current) =>
      current?.documentId === documentId ? null : current
    );
    setQuotedPassage((current) =>
      current?.documentId === documentId ? null : current
    );

    try {
      await workspace.deleteDocument(documentId);
    } catch (error) {
      setDeleteError({
        documentId,
        fileName,
        message: toErrorMessage(error, "Could not delete the document."),
      });
    }
  }

  useEffect(() => {
    if (!deleteError) {
      return;
    }
    const timer = window.setTimeout(() => setDeleteError(null), 6000);
    return () => window.clearTimeout(timer);
  }, [deleteError]);

  function prefetchDocument(documentId: string) {
    if (documentId === document?.documentId) {
      return;
    }

    const target = workspace.workspace?.documents.find(
      (item) => item.documentId === documentId
    );
    if (target && isPdfDocument(target)) {
      prefetchPdf(documentId, `/api/documents/${documentId}/file`);
    }
  }

  async function handleSelectDocument(documentId: string) {
    if (documentId === document?.documentId) {
      return;
    }

    prefetchDocument(documentId);
    setPanelTab("document");
    setMobileTab("document");

    try {
      await workspace.selectDocument(documentId);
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
        uploadDisabled={uploadDisabled}
        isUploading={isPreparing}
        remainingChats={remainingChats ?? GUEST_CHAT_LIMIT}
        isAuthenticated={isAuthenticated}
        userEmail={userEmail}
        theme={theme}
        onSelect={(documentId) => void handleSelectDocument(documentId)}
        onPrefetch={prefetchDocument}
        onDelete={requestDelete}
        onUpload={() => fileInputRef.current?.click()}
        onImport={() => setShowUrlImport(true)}
        onToggleTheme={toggleTheme}
        onSignIn={() => openAuth("sign-in")}
        onSignUp={() => openAuth("sign-up")}
        onSignOut={() => void handleSignOut()}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Tablet / mobile top bar */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-3 text-sidebar-foreground xl:hidden">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <BookifyLogo className="size-6" />
            {documents.length > 1 ? (
              <select
                value={activeDocumentId ?? ""}
                onChange={(event) =>
                  void handleSelectDocument(event.target.value)
                }
                aria-label="Switch document"
                className="min-w-0 max-w-[200px] flex-1 truncate rounded-md border border-border-strong bg-background/60 px-2 py-1 text-[12px] font-medium text-foreground outline-none"
              >
                {documents.map((doc) => (
                  <option
                    key={doc.documentId}
                    value={doc.documentId}
                    className="bg-card text-foreground"
                  >
                    {doc.fileName}
                  </option>
                ))}
              </select>
            ) : (
              <p className="truncate text-[13.5px] font-semibold tracking-tight text-sidebar-accent-foreground">
                Bookify
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              {theme === "dark" ? (
                <Sun className="size-3.5" />
              ) : (
                <Moon className="size-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowUrlImport(true)}
              disabled={uploadDisabled}
              aria-label="Import URL"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground disabled:opacity-40"
            >
              <Link2 className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadDisabled}
              aria-label="Add document"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground disabled:opacity-40"
            >
              {isPreparing ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <Plus className="size-3.5" />
              )}
            </button>
            {isAuthenticated ? (
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="flex h-7 items-center rounded-md px-2 text-[12px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                Sign out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAuth("sign-in")}
                className="flex h-7 items-center gap-1 rounded-lg bg-sidebar-primary px-2.5 text-[12px] font-medium text-sidebar-primary-foreground transition-opacity hover:opacity-90"
              >
                <LogIn className="size-3.5" />
                Log in
              </button>
            )}
          </div>
        </div>

        {/* Mobile pane switcher — only shown when a document is active */}
        {document ? (
          <div className="shrink-0 border-b border-border bg-background px-3 py-2 md:hidden">
            <div
              role="tablist"
              aria-label="Workspace view"
              className="flex rounded-lg bg-secondary p-0.5"
            >
              {(["chat", "document"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  onClick={() => setMobileTab(tab)}
                  aria-selected={mobileTab === tab}
                  className={cn(
                    "flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-[12.5px] font-medium transition-all",
                    mobileTab === tab
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span>{tab === "chat" ? "Chat" : "Document"}</span>
                  {tab === "document" &&
                  (isPdfDocument(document) || viewerChunk) ? (
                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {isPdfDocument(document)
                        ? `p. ${viewerPage}`
                        : `chunk ${viewerChunk}`}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1">
          <section
            className={cn(
              "min-h-0 min-w-0 flex-1 bg-background md:flex",
              document && "md:border-r md:border-border",
              !document || mobileTab === "chat" ? "flex" : "hidden"
            )}
          >
            <ChatPanel
              document={document}
              viewerPage={viewerPage}
              viewerChunk={viewerChunk}
              messages={chat.messages}
              isChatEmpty={isChatEmpty}
              showStarters={showStarters}
              prompt={chat.prompt}
              mode={chat.mode}
              onModeChange={chat.setMode}
              isSending={chat.isSending}
              isPreparing={isPreparing}
              uploadPhase={uploadPhase}
              uploadingFileName={uploadingFileName}
              uploadProgress={uploadProgress}
              canSend={canSend}
              uploadDisabled={uploadDisabled}
              uploadAllowed={uploadAllowed}
              limitReached={limitReached}
              isAuthenticated={isAuthenticated}
              messagesViewportRef={messagesViewportRef}
              onMessagesScroll={handleMessagesScroll}
              onFile={(file) => void handleUpload(file)}
              onInvalidFile={(message) => chat.appendAssistant(message)}
              onUploadClick={() => fileInputRef.current?.click()}
              onImportUrlClick={() => setShowUrlImport(true)}
              onSignInClick={() => openAuth("sign-in")}
              onPromptChange={chat.setPrompt}
              onSend={handleComposerSend}
              onStop={chat.handleStop}
              onRetryMessage={(retryPrompt) =>
                void chat.handleSend(retryPrompt)
              }
              onFollowupClick={(question) => void chat.handleSend(question)}
              onCitationClick={handleCitationClick}
              quotedPassage={activeQuotedPassage}
              onClearQuotedPassage={() => setQuotedPassage(null)}
              composerTextareaRef={composerTextareaRef}
            />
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
                onClampPage={clampViewerPage}
                chunk={viewerChunk}
                highlightText={viewerHighlightText}
                highlightNonce={viewerHighlightNonce}
                activeTab={panelTab}
                onTabChange={setPanelTab}
                isRetrying={Boolean(
                  document && retryingDocumentId === document.documentId
                )}
                onDelete={
                  document ? () => requestDelete(document.documentId) : undefined
                }
                onRetry={document ? () => void handleRetryDocument() : undefined}
                isRegeneratingInsights={Boolean(
                  document &&
                    regeneratingInsightsDocumentId === document.documentId
                )}
                onRegenerateInsights={
                  document ? () => void handleRegenerateInsights() : undefined
                }
                onCitationClick={handleCitationClick}
                aiDisabledReason={selectionAiDisabledReason}
                onExplainSelection={handleExplainSelection}
                onAskSelection={handleAskSelection}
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

      <DeleteDocumentDialog
        document={pendingDelete}
        onCancel={() => setPendingDelete(null)}
        onConfirm={(documentId) => {
          const fileName = pendingDelete?.fileName ?? "document";
          void executeDelete(documentId, fileName);
        }}
      />

      {deleteError ? (
        <div
          role="alert"
          className="fixed bottom-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2.5 rounded-xl border border-destructive/25 bg-popover px-3.5 py-2.5 text-[12.5px] text-foreground shadow-popover"
        >
          <AlertCircle className="size-4 shrink-0 text-destructive" />
          <span className="truncate">{deleteError.message}</span>
          <button
            type="button"
            onClick={() =>
              void executeDelete(deleteError.documentId, deleteError.fileName)
            }
            className="shrink-0 font-medium text-destructive underline decoration-destructive/40 underline-offset-4 hover:decoration-destructive"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => setDeleteError(null)}
            aria-label="Dismiss error"
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}
    </main>
  );
}
