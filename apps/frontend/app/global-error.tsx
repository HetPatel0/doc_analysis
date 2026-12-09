"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";
import { RotateCcw } from "lucide-react";

export default function GlobalError({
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
    <html lang="en">
      <body>
        <main
          style={{
            display: "flex",
            minHeight: "100dvh",
            alignItems: "center",
            justifyContent: "center",
            padding: "1.25rem",
            backgroundColor: "#FAFBFD",
            color: "#0F172A",
            fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif",
          }}
        >
          <div
            style={{
              maxWidth: "24rem",
              border: "1px solid #E2E8F0",
              backgroundColor: "#FFFFFF",
              padding: "1.5rem",
              textAlign: "left",
            }}
          >
            <h2
              style={{
                fontSize: "1rem",
                fontWeight: 600,
                letterSpacing: "-0.02em",
                margin: 0,
              }}
            >
              Something went wrong
            </h2>
            <p
              style={{
                color: "#475569",
                fontSize: "0.75rem",
                lineHeight: 1.67,
                marginTop: "0.5rem",
              }}
            >
              The app hit an unexpected error. The issue has been reported.
            </p>
            <button
              type="button"
              onClick={() => unstable_retry()}
              style={{
                marginTop: "1.25rem",
                display: "inline-flex",
                alignItems: "center",
                gap: "0.5rem",
                height: "2rem",
                padding: "0 0.875rem",
                background: "#2563EB",
                color: "#FFFFFF",
                fontSize: "0.75rem",
                fontWeight: 500,
                border: "none",
                cursor: "pointer",
              }}
            >
              <RotateCcw style={{ width: "0.875rem", height: "0.875rem" }} />
              Try again
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
