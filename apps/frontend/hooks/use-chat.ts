"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { Message } from "@/components/chat-message";
import {
  getCachedMessages,
  setCachedMessages,
  updateCachedMessages,
} from "@/lib/chat-cache";
import { citationsFromSources } from "@/lib/citations";
import { reportError, toErrorMessage } from "@/lib/errors";
import {
  isAnswerMode,
  type AnswerMode,
  type Citation,
  type DocumentSummary,
} from "@/lib/workspace-types";

const ANSWER_MODE_STORAGE_KEY = "bookify:answer-mode";

type ErrorResponse = { detail?: string };

type HistoryResponse = {
  messages?: Array<{
    id: string;
    role: "user" | "assistant";
    content: string;
    citations?: Citation[];
  }>;
  detail?: string;
};

const initialMessages: Message[] = [
  {
    id: "welcome",
    role: "assistant",
    content:
      "Add a document to begin. Guest mode allows one document and three chat messages before login is required.",
  },
];

function documentIntroMessage(document: DocumentSummary): Message {
  let statusLine: string;
  if (document.status === "ready") {
    statusLine = "You can ask questions now.";
  } else if (document.status === "failed") {
    const detail = document.error?.trim();
    statusLine = detail
      ? `Indexing failed. ${detail} Use "Retry indexing" in the document pane to try again.`
      : 'Indexing failed. Use "Retry indexing" in the document pane to try again.';
  } else if (document.stalled) {
    statusLine =
      'Indexing stopped making progress. Use "Retry indexing" in the document pane to try again.';
  } else {
    statusLine = "Indexing is still in progress.";
  }

  return {
    id: `document-${document.documentId}`,
    role: "assistant",
    content: `Current document: "${document.fileName}". ${statusLine}`,
  };
}

function parseSseBuffer(buffer: string) {
  const events = buffer.split("\n\n");
  const remainder = events.pop() ?? "";
  const parsed: Array<{ event: string; data: string }> = [];

  for (const raw of events) {
    let event = "message";
    let data = "";
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data += line.slice(5).trim();
      }
    }
    parsed.push({ event, data });
  }

  return { parsed, remainder };
}

type UseChatOptions = {
  document: DocumentSummary | null;
  onAfterSend?: () => void;
  onStreamUpdate?: () => void;
  onLimitReached?: () => void;
};

export function useChat({
  document,
  onAfterSend,
  onStreamUpdate,
  onLimitReached,
}: UseChatOptions) {
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [prompt, setPrompt] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [mode, setModeState] = useState<AnswerMode>("balanced");
  const abortRef = useRef<AbortController | null>(null);
  const documentRef = useRef(document);
  documentRef.current = document;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(ANSWER_MODE_STORAGE_KEY);
      if (isAnswerMode(saved)) {
        setModeState(saved);
      }
    } catch {
      // Storage unavailable (private mode, SSR, etc.); keep default.
    }
  }, []);

  const setMode = useCallback((next: AnswerMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem(ANSWER_MODE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota/access errors.
    }
  }, []);

  /**
   * Update a chat's messages whether it is still the active document (state +
   * cache) or was switched away from mid-stream (cache only, so the newer
   * document's visible messages are never touched).
   */
  const updateChatMessages = useCallback(
    (documentId: string, update: (current: Message[]) => Message[]) => {
      if (documentRef.current?.documentId === documentId) {
        setMessages((current) => {
          const next = update(current);
          setCachedMessages(documentId, next);
          return next;
        });
      } else {
        updateCachedMessages(documentId, update);
      }
    },
    []
  );

  const appendAssistant = useCallback((content: string) => {
    const documentId = documentRef.current?.documentId;
    const nextMessage: Message = {
      id: crypto.randomUUID(),
      role: "assistant",
      content,
    };
    if (documentId) {
      updateChatMessages(documentId, (current) => [...current, nextMessage]);
      return;
    }
    setMessages((current) => [...current, nextMessage]);
  }, [updateChatMessages]);

  useEffect(() => {
    abortRef.current?.abort();
    const documentId = document?.documentId;

    if (!documentId) {
      setMessages(initialMessages);
      return;
    }

    const activeDocument = documentRef.current;
    const cached = getCachedMessages(documentId);
    const initial = cached ?? (activeDocument ? [documentIntroMessage(activeDocument)] : null);
    if (initial) {
      setMessages(initial);
      if (!cached) {
        setCachedMessages(documentId, initial);
      }
    }

    let cancelled = false;

    async function load() {
      const currentDocument = documentRef.current;
      if (!currentDocument || currentDocument.documentId !== documentId) {
        return;
      }

      try {
        const response = await fetch(
          `/api/documents/${documentId}/messages`,
          { cache: "no-store" }
        );
        const result = ((await response.json()) as HistoryResponse) ?? {};

        if (!response.ok || !Array.isArray(result.messages)) {
          throw new Error(result.detail ?? "Could not load messages.");
        }

        if (cancelled) {
          return;
        }

        // If the user sent a message (or a stream updated the cache) while
        // history was in flight, keep the local optimistic state instead of
        // clobbering it with the older snapshot.
        if (initial && getCachedMessages(documentId) !== initial) {
          return;
        }

        const history: Message[] = result.messages
          .filter(
            (item) =>
              (item.role === "user" || item.role === "assistant") &&
              typeof item.content === "string" &&
              item.content.trim()
          )
          .map((item) => {
            const citations =
              item.role === "assistant" &&
              Array.isArray(item.citations) &&
              item.citations.length > 0
                ? item.citations
                : undefined;
            return {
              id: item.id,
              role: item.role,
              content: item.content,
              ...(citations ? { citations } : {}),
            };
          });

        const next =
          history.length > 0
            ? history
            : [
                documentIntroMessage(
                  documentRef.current ?? currentDocument
                ),
              ];
        setMessages(next);
        setCachedMessages(documentId, next);
      } catch (error) {
        if (cancelled) {
          return;
        }
        reportError(error, { scope: "useChat.loadHistory", documentId });
        const fallback = [
          documentIntroMessage(documentRef.current ?? currentDocument),
        ];
        setMessages(fallback);
        setCachedMessages(documentId, fallback);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [document?.documentId]);

  // Keep the intro status message aligned with live status changes (e.g.
  // indexing -> failed or stalled -> queued -> ready) when no user messages
  // exist yet, including entries restored from chat-cache.
  useEffect(() => {
    if (!document) {
      return;
    }
    const introId = `document-${document.documentId}`;
    const updatedIntro = documentIntroMessage(document);
    setMessages((current) => {
      const idx = current.findIndex((item) => item.id === introId);
      if (idx === -1 || current[idx].content === updatedIntro.content) {
        return current;
      }
      const next = current.map((item, i) => (i === idx ? updatedIntro : item));
      setCachedMessages(document.documentId, next);
      return next;
    });
  }, [document]);

  const handleSend = useCallback(
    async (overridePrompt?: string) => {
      const activeDocument = document;
      const trimmed = (overridePrompt ?? prompt).trim();

      if (!activeDocument || !trimmed || isSending) {
        return;
      }

      const documentId = activeDocument.documentId;
      const recentHistory = messages
        .filter((message) => message.id !== "welcome" && !message.error)
        .slice(-6)
        .map((message) => ({ role: message.role, content: message.content }));

      const assistantId = crypto.randomUUID();
      const controller = new AbortController();
      abortRef.current = controller;

      updateChatMessages(documentId, (current) => [
        ...current,
        { id: crypto.randomUUID(), role: "user", content: trimmed },
        { id: assistantId, role: "assistant", content: "", streaming: true },
      ]);
      setPrompt("");
      setIsSending(true);
      onStreamUpdate?.();

      let streamedChars = 0;

      try {
        const response = await fetch("/api/documents/chat/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            documentId,
            message: trimmed,
            history: recentHistory,
            mode,
          }),
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          const result =
            ((await response.json().catch(() => null)) as ErrorResponse | null) ??
            {};
          throw new Error(result.detail ?? "Could not send the message.");
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let readerDone = false;

        while (!readerDone) {
          const { value, done } = await reader.read();
          readerDone = done;

          if (!value) {
            continue;
          }

          buffer += decoder.decode(value, { stream: true });
          const { parsed, remainder } = parseSseBuffer(buffer);
          buffer = remainder;

          for (const { event, data } of parsed) {
            if (event === "sources") {
              const payload = JSON.parse(data) as {
                sources?: string[];
                citations?: Citation[];
              };
              const citations = payload.citations?.length
                ? payload.citations
                : citationsFromSources(payload.sources ?? []);
              updateChatMessages(documentId, (current) =>
                current.map((item) =>
                  item.id === assistantId ? { ...item, citations } : item
                )
              );
            } else if (event === "token" && data) {
              const { token } = JSON.parse(data) as { token: string };
              streamedChars += token.length;
              updateChatMessages(documentId, (current) =>
                current.map((item) =>
                  item.id === assistantId
                    ? { ...item, content: item.content + token }
                    : item
                )
              );
              onStreamUpdate?.();
            } else if (event === "done") {
              updateChatMessages(documentId, (current) =>
                current.map((item) =>
                  item.id === assistantId ? { ...item, streaming: false } : item
                )
              );
              onStreamUpdate?.();
            } else if (event === "followups" && data) {
              const payload = JSON.parse(data) as { questions?: unknown };
              const questions = Array.isArray(payload.questions)
                ? payload.questions.filter(
                    (q): q is string =>
                      typeof q === "string" && q.trim().length > 0
                  )
                : [];
              if (questions.length > 0) {
                updateChatMessages(documentId, (current) =>
                  current.map((item) =>
                    item.id === assistantId
                      ? { ...item, followups: questions }
                      : item
                  )
                );
                onStreamUpdate?.();
              }
            } else if (event === "error") {
              const { detail } = JSON.parse(data) as { detail?: string };
              throw new Error(detail ?? "Chat request failed.");
            }
          }
        }

        updateChatMessages(documentId, (current) =>
          current.map((item) =>
            item.id === assistantId ? { ...item, streaming: false } : item
          )
        );
        onStreamUpdate?.();
        onAfterSend?.();
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          updateChatMessages(documentId, (current) =>
            current.map((item) =>
              item.id === assistantId ? { ...item, streaming: false } : item
            )
          );
          return;
        }

        if (documentRef.current?.documentId !== documentId) {
          return;
        }

        reportError(error, { scope: "useChat.handleSend" });
        const message = toErrorMessage(error, "Could not send the message.");

        if (streamedChars === 0) {
          updateChatMessages(documentId, (current) =>
            current.map((item) =>
              item.id === assistantId
                ? {
                    ...item,
                    content: message,
                    streaming: false,
                    error: true,
                    retryPrompt: trimmed,
                  }
                : item
            )
          );
        } else {
          updateChatMessages(documentId, (current) => [
            ...current.map((item) =>
              item.id === assistantId ? { ...item, streaming: false } : item
            ),
            {
              id: crypto.randomUUID(),
              role: "assistant",
              content: message,
              error: true,
              retryPrompt: trimmed,
            },
          ]);
        }

        if (/guest chats|log in|limit/i.test(message)) {
          onLimitReached?.();
        }
      } finally {
        if (abortRef.current === controller) {
          setIsSending(false);
          abortRef.current = null;
        }
      }
    },
    [
      document,
      isSending,
      messages,
      mode,
      onAfterSend,
      onLimitReached,
      onStreamUpdate,
      prompt,
      updateChatMessages,
    ]
  );

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  return {
    messages,
    prompt,
    setPrompt,
    mode,
    setMode,
    isSending,
    handleSend,
    handleStop,
    appendAssistant,
  };
}
