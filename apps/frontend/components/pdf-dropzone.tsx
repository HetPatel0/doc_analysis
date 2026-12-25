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
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-primary bg-background/90">
          <div className="flex flex-col items-center gap-2 text-center">
            <UploadCloud className="size-6 text-primary" />
            <p className="text-[13px] font-medium text-foreground">
              Drop your document here
            </p>
          </div>
        </div>
      ) : null}

      {isUploading ? (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20">
          <div className="border border-primary/40 bg-card px-3 py-2.5">
            <div className="mb-2 flex items-center justify-between gap-3 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <LoaderCircle className="size-3 shrink-0 animate-spin" />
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
                <span className="shrink-0 tabular-nums">{progress}%</span>
              )}
            </div>
            <div className="h-[2px] overflow-hidden bg-foreground/[0.08]">
              <div
                className={cn(
                  "h-full bg-primary transition-[width] duration-200 ease-out",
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
