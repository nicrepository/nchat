import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:5173";
const shardIndex = process.env.NCHAT_E2E_SHARD;
// Which look the suite runs in (issue #1392): the current one, or the redesign
// as a browser that already chose it. e2e/helpers/look.ts reads the same variable.
const redesign = process.env.NCHAT_E2E_LOOK === "redesign";

export default defineConfig({
  testDir: "./e2e",
  shard: shardIndex ? { current: Number(shardIndex), total: 3 } : undefined,
  // The strict ResizeObserver controls run only with their dedicated configuration.
  testIgnore: "**/resize-observer-gate.spec.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "on-first-retry",
    storageState: redesign
      ? {
          cookies: [],
          origins: [
            { origin: baseURL, localStorage: [{ name: "nchat.appearance.redesign", value: "on" }] },
          ],
        }
      : undefined,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // Calls request real getUserMedia() permission (RF-23 preflight).
        // Fake devices keep that deterministic without a physical camera/mic;
        // permissions are granted per test via context.grantPermissions.
        launchOptions: {
          args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        },
      },
    },
  ],
  webServer: {
    command: "pnpm dev --host 127.0.0.1 --port 5173",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
