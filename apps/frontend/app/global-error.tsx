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
            backgroundColor: "#141416",
            color: "#ededef",
            fontFamily:
              'Geist, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          }}
        >
          <div
            style={{
              maxWidth: "24rem",
              width: "100%",
              border: "1px solid rgba(255,255,255,0.12)",
              borderRadius: "1rem",
              backgroundColor: "#1c1c1f",
              padding: "1.75rem",
              textAlign: "left",
              boxShadow: "0 18px 40px -10px rgba(0, 0, 0, 0.55)",
            }}
          >
            <h2
              style={{
                fontSize: "1rem",
                fontWeight: 600,
                letterSpacing: "-0.015em",
                margin: 0,
              }}
            >
              Something went wrong
            </h2>
            <p
              style={{
                color: "#9a9aa4",
                fontSize: "0.84rem",
                lineHeight: 1.6,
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
                height: "2.25rem",
                padding: "0 1rem",
                borderRadius: "0.5rem",
                background: "#ededef",
                color: "#111113",
                fontSize: "0.8125rem",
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
