"use client";

import { useRef } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";

type DeleteDocumentDialogProps = {
  document: { documentId: string; fileName: string } | null;
  onCancel: () => void;
  onConfirm: (documentId: string) => void;
};

export function DeleteDocumentDialog({
  document,
  onCancel,
  onConfirm,
}: DeleteDocumentDialogProps) {
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog.Root
      open={Boolean(document)}
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Popup
            role="alertdialog"
            initialFocus={cancelButtonRef}
            className="relative w-full max-w-[380px] rounded-2xl border border-border-strong bg-popover p-6 shadow-popover outline-none transition-[opacity,transform] duration-150 data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0"
          >
            <Dialog.Close
              aria-label="Close"
              className="absolute right-4 top-4 flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X className="size-4" />
            </Dialog.Close>

            <div className="flex flex-col gap-1.5 pr-8">
              <div className="mb-2 flex size-9 items-center justify-center rounded-xl border border-destructive/20 bg-destructive/10 text-destructive">
                <Trash2 className="size-4" />
              </div>
              <Dialog.Title className="text-[17px] font-semibold tracking-tight text-foreground">
                Delete document?
              </Dialog.Title>
              <Dialog.Description className="text-[13px] leading-relaxed text-muted-foreground">
                <span className="line-clamp-2 break-words font-medium text-foreground">
                  {document?.fileName}
                </span>{" "}
                and its chat history will be permanently removed.
              </Dialog.Description>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <Button
                ref={cancelButtonRef}
                type="button"
                variant="outline"
                onClick={onCancel}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={() => {
                  if (document) {
                    onConfirm(document.documentId);
                  }
                }}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                Delete
              </Button>
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
