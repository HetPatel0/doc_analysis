"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";
import { RotateCcw } from "lucide-react";

import { Button } from "@/components/ui/button";

export default function Error({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <main className="app-canvas flex h-[100dvh] items-center justify-center px-4">
      <div className="flex w-full max-w-sm flex-col items-center gap-5 rounded-2xl border border-border-strong bg-card px-6 py-8 text-center shadow-popover">
        <div className="space-y-2">
          <h1 className="text-[16px] font-semibold tracking-tight text-foreground">
            Something went wrong
          </h1>
          <p className="text-[13.5px] leading-relaxed text-muted-foreground">
            The app hit an unexpected error. You can try again, and the issue has
            been reported.
          </p>
        </div>
        <Button onClick={() => unstable_retry()} className="rounded-lg">
          <RotateCcw className="size-3.5" />
          Try again
        </Button>
      </div>
    </main>
  );
}
