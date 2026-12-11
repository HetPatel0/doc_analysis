import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const externalBaseUrl = process.env.E2E_BASE_URL;
const baseURL = externalBaseUrl ?? "http://127.0.0.1:3000";

function resolveSystemChromium(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }

  // In CI, Playwright uses its own installed Chromium. Locally, reuse system
  // Chromium when available so tests run without downloading a second browser.
  if (process.env.CI) {
    return undefined;
  }

  const candidates = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  return candidates.find((candidate) => existsSync(candidate));
}

const executablePath = resolveSystemChromium();

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: executablePath ? { executablePath } : undefined,
      },
    },
  ],
  webServer: externalBaseUrl
    ? undefined
    : {
        command: process.env.CI
          ? "node ./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3000"
          : "node ./node_modules/next/dist/bin/next dev --webpack --hostname 127.0.0.1 --port 3000",
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        env: {
          DATABASE_URL:
            process.env.DATABASE_URL ?? "postgresql://ci:ci@127.0.0.1:5432/ci",
          BETTER_AUTH_SECRET:
            process.env.BETTER_AUTH_SECRET ??
            "ci-only-secret-ci-only-secret-1234",
          BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? baseURL,
          BACKEND_API_URL: process.env.BACKEND_API_URL ?? "http://127.0.0.1:8000",
          NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL ?? baseURL,
        },
      },
});
