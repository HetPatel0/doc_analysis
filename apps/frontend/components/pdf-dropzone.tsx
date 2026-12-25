"use client";

import { useRef, useState, type DragEvent, type ReactNode } from "react";
import { LoaderCircle, UploadCloud } from "lucide-react";

import { type UploadPhase } from "@/hooks/use-document-lifecycle";
import { validateUploadFile } from "@/lib/upload";
import { cn } from "@/lib/utils";

type PdfDropzoneProps = {
  onFile: (file: File) => void;
  onInvalid?: (message: string) => void;
  disabled?: boolean;
  isUploading?: boolean;
  uploadPhase?: UploadPhase;
  uploadingFileName?: string | null;
  progress?: number;
  className?: string;
  children: ReactNode;
};

export function PdfDropzone({
  onFile,
  onInvalid,
  disabled = false,
  isUploading = false,
  uploadPhase = "idle",
  uploadingFileName = null,
  progress = 0,
  className,
  children,
}: PdfDropzoneProps) {
  const dragDepth = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (disabled) {
      return;
    }
    dragDepth.current += 1;
    setIsDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (!disabled) {
      event.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) {
      setIsDragging(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setIsDragging(false);

    if (disabled) {
      return;
    }

    const file = event.dataTransfer.files?.[0];
    if (!file) {
      return;
    }

    const validationError = validateUploadFile(file);
    if (validationError) {
      onInvalid?.(validationError);
      return;
    }

    onFile(file);
  }

  const showOverlay = isDragging && !disabled;

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn("relative", className)}
    >
      {children}

      {showOverlay ? (
        <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-foreground/30 bg-background/90 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-2.5 text-center">
            <div className="flex size-11 items-center justify-center rounded-2xl bg-secondary text-foreground">
              <UploadCloud className="size-5" />
            </div>
            <p className="text-[14px] font-medium text-foreground">
              Drop your document here
            </p>
            <p className="text-[12px] text-muted-foreground">
              PDF, DOCX, TXT, or Markdown
            </p>
          </div>
        </div>
      ) : null}

      {isUploading ? (
        <div className="pointer-events-none absolute inset-x-5 bottom-24 z-20 mx-auto max-w-[420px]">
          <div className="rounded-xl border border-border-strong bg-popover px-3.5 py-3 shadow-popover">
            <div className="mb-2 flex items-center justify-between gap-3 text-[12px] font-medium text-foreground">
              <span className="inline-flex min-w-0 items-center gap-2">
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                <span className="truncate">
                  {uploadPhase === "saving"
                    ? "Upload sent · Saving document…"
                    : uploadPhase === "importing"
                      ? "Importing web page…"
                      : uploadingFileName
                        ? `Uploading ${uploadingFileName}`
                        : "Uploading document"}
                </span>
              </span>
              {uploadPhase === "importing" ? null : (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {progress}%
                </span>
              )}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
              <div
                className={cn(
                  "h-full rounded-full bg-primary transition-[width] duration-200 ease-out",
                  (uploadPhase === "saving" || uploadPhase === "importing") &&
                    "w-full animate-pulse"
                )}
                style={
                  uploadPhase === "saving" || uploadPhase === "importing"
                    ? undefined
                    : { width: `${Math.min(100, Math.max(0, progress))}%` }
                }
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
