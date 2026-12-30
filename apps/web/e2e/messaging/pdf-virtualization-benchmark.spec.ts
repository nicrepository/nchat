import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";
import { MAX_CONCURRENT_PREVIEWS } from "../../src/chat/previewScheduler";

/**
 * Generates a tiny valid JPEG with the given SOF0 width/height? Simpler:
 * Playwright tests run inside Chromium, where OffscreenCanvas/canvas encodes
 * genuine portrait and landscape JPEGs of exact dimensions in <5ms.
 */
async function createSizedJpeg(page: Page, width: number, height: number, color: string) {
  const base64 = await page.evaluate(
    async ({ w, h, fill }) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, w, h);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((b) => resolve(b!), "image/jpeg", 0.7),
      );
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    },
    { w: width, h: height, fill: color },
  );
  return Buffer.from(base64, "base64");
}

async function instrumentPdfRuntime(page: Page) {
  await page.addInitScript(() => {
    const tracker = {
      created: 0,
      revoked: 0,
      live: 0,
      maxLive: 0,
      inFlightFetch: 0,
      peakConcurrency: 0,
    };
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      tracker.created += 1;
      tracker.live += 1;
      if (tracker.live > tracker.maxLive) tracker.maxLive = tracker.live;
      return origCreate(obj);
    };
    URL.revokeObjectURL = (url: string) => {
      if (url.startsWith("blob:")) {
        tracker.revoked += 1;
        tracker.live = Math.max(0, tracker.live - 1);
      }
      return origRevoke(url);
    };
    const origFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/document-preview/pages/")) {
        return origFetch(input, init);
      }
      tracker.inFlightFetch += 1;
      if (tracker.inFlightFetch > tracker.peakConcurrency) {
        tracker.peakConcurrency = tracker.inFlightFetch;
      }
      return origFetch(input, init).finally(() => {
        tracker.inFlightFetch = Math.max(0, tracker.inFlightFetch - 1);
      });
    };
    (window as unknown as { __pdfRuntimeTracker: typeof tracker }).__pdfRuntimeTracker = tracker;
  });
}

async function readRuntimeTracker(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __pdfRuntimeTracker: {
            created: number;
            revoked: number;
            live: number;
            maxLive: number;
            inFlightFetch: number;
            peakConcurrency: number;
          };
        }
      ).__pdfRuntimeTracker,
  );
}

test.describe("PDF virtualization benchmark (#1206)", () => {
  test("virtualizes a 120-page mixed-orientation PDF with stable layout and bounded memory", async ({
    page,
  }, testInfo: TestInfo) => {
    const totalPages = 120;
    const channelId = uniqueId(testInfo, "pdf-bench-120");
    const attachmentId = "pdf-bench-120";
    await instrumentPdfRuntime(page);

    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Benchmark PDF",
      messages: [
        makeMessage({
          id: "m-bench",
          body_text: "Relatório longo",
          attachments: [
            {
              id: attachmentId,
              filename: "relatorio-120.pdf",
              content_type: "application/pdf",
              size_bytes: 4_800_000,
              status: "clean",
              preview_status: "ready",
            },
          ],
        }),
      ],
    });
    await installMessagingMocks(page, scenario);

    const portrait = await createSizedJpeg(page, 905, 1280, "#eef2ff");
    const landscape = await createSizedJpeg(page, 1280, 720, "#fef3c7");
    const pagesMeta = Array.from({ length: totalPages }, (_, i) =>
      i % 2 === 0
        ? { number: i + 1, width: 905, height: 1280 }
        : { number: i + 1, width: 1280, height: 720 },
    );

    const requested: number[] = [];
    const live = new Set<unknown>();
    let routePeakConcurrency = 0;
    let originalContentRequests = 0;
    const base = `**/api/files/attachments/${attachmentId}`;

    page.on("requestfailed", (request) => {
      live.delete(request);
    });
    await page.route(`${base}/content`, (route) => {
      originalContentRequests += 1;
      return route.abort();
    });
    await page.route(`${base}/document-preview`, (route) =>
      route.fulfill({
        json: {
          data: {
            attachmentId,
            kind: "pages",
            pageCount: totalPages,
            labels: Array.from({ length: totalPages }, (_, i) => `Página ${i + 1}`),
            pages: pagesMeta,
          },
        },
      }),
    );
    await page.route(`${base}/document-preview/pages/*`, async (route) => {
      const request = route.request();
      const pageNumber = Number(request.url().split("/").pop());
      requested.push(pageNumber);
      live.add(request);
      routePeakConcurrency = Math.max(routePeakConcurrency, live.size);
      await new Promise((resolve) => setTimeout(resolve, 25));
      live.delete(request);
      await route
        .fulfill({
          contentType: "image/jpeg",
          body: pageNumber % 2 === 1 ? portrait : landscape,
        })
        .catch(() => {});
    });

    await page.goto(`/chat/channel/${channelId}`);
    await page.getByTestId(`chat-message-attachment-document-${attachmentId}`).click();

    const canvas = page.getByRole("region", { name: "Páginas do documento" });
    const stage = page.getByTestId("pdf-virtual-stage");
    await expect(stage).toBeVisible();

    const page1 = canvas.locator('[data-pdf-page="1"]');
    const initialHeight = (await page1.boundingBox())!.height;
    const initialStageHeight = (await stage.boundingBox())!.height;

    await expect(canvas.getByRole("img", { name: "Página 1", exact: true })).toBeVisible();
    const afterLoadHeight = (await page1.boundingBox())!.height;
    const afterLoadStageHeight = (await stage.boundingBox())!.height;
    const maxLayoutShiftPx = Math.max(
      Math.abs(afterLoadHeight - initialHeight),
      Math.abs(afterLoadStageHeight - initialStageHeight),
    );

    const mountedAtOpen = await canvas.locator("[data-pdf-page]").count();
    const requestsAtOpen = [...requested];

    // Jump straight to the end (page 120), skipping middle pages.
    await canvas.focus();
    await page.keyboard.press("End");
    await expect(canvas.getByRole("img", { name: "Página 120", exact: true })).toBeVisible();
    await expect(page.getByText("Página 120 de 120")).toBeVisible();

    const mountedAtEnd = await canvas.locator("[data-pdf-page]").count();
    const maxMountedDomPages = Math.max(mountedAtOpen, mountedAtEnd);

    // Jump to middle (around page 60).
    await canvas.evaluate((el) => {
      el.scrollTop = Math.floor(el.scrollHeight / 2);
    });
    await expect.poll(() => canvas.locator("[data-pdf-page]").count()).toBeLessThanOrEqual(12);
    const mountedAtMid = await canvas.locator("[data-pdf-page]").count();

    const runtimeStats = await readRuntimeTracker(page);
    const skippedMiddleRequests = requested.filter((n) => n >= 20 && n <= 40).length;

    const metrics = {
      totalPages,
      maxMountedDomPages: Math.max(maxMountedDomPages, mountedAtMid),
      mountedAtOpen,
      mountedAtMid,
      mountedAtEnd,
      requestsAtOpenCount: requestsAtOpen.length,
      totalRequests: requested.length,
      peakConcurrency: runtimeStats.peakConcurrency,
      routePeakConcurrency,
      maxLiveBlobUrls: runtimeStats.maxLive,
      revokedBlobUrls: runtimeStats.revoked,
      maxLayoutShiftPx,
      skippedMiddleRequests,
      originalContentRequests,
    };

    await testInfo.attach("pdf-virtualization-metrics.json", {
      body: JSON.stringify(metrics, null, 2),
      contentType: "application/json",
    });

    expect(metrics.maxMountedDomPages).toBeLessThanOrEqual(12);
    expect(metrics.maxLiveBlobUrls).toBeLessThanOrEqual(12);
    expect(metrics.revokedBlobUrls).toBeGreaterThan(0);
    expect(requestsAtOpen).not.toContain(120);
    expect(metrics.peakConcurrency).toBeLessThanOrEqual(MAX_CONCURRENT_PREVIEWS);
    expect(metrics.maxLayoutShiftPx).toBeLessThanOrEqual(1);
    expect(metrics.originalContentRequests).toBe(0);
  });

  test("compensates scroll anchor on legacy 20-page PDF without manifest dimensions", async ({
    page,
  }, testInfo: TestInfo) => {
    const totalPages = 20;
    const channelId = uniqueId(testInfo, "pdf-legacy-20");
    const attachmentId = "pdf-legacy-20";
    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "PDF Legado",
      messages: [
        makeMessage({
          id: "m-legacy",
          body_text: "Sem dimensões prévias",
          attachments: [
            {
              id: attachmentId,
              filename: "legado-20.pdf",
              content_type: "application/pdf",
              size_bytes: 1_200_000,
              status: "clean",
              preview_status: "ready",
            },
          ],
        }),
      ],
    });
    await installMessagingMocks(page, scenario);

    const landscape = await createSizedJpeg(page, 1280, 720, "#dbeafe");
    let releasePage9!: () => void;
    const page9Gate = new Promise<void>((resolve) => {
      releasePage9 = resolve;
    });

    const base = `**/api/files/attachments/${attachmentId}`;
    await page.route(`${base}/document-preview`, (route) =>
      route.fulfill({
        json: {
          data: {
            attachmentId,
            kind: "pages",
            pageCount: totalPages,
            labels: Array.from({ length: totalPages }, (_, i) => `Página ${i + 1}`),
          },
        },
      }),
    );
    await page.route(`${base}/document-preview/pages/*`, async (route) => {
      const pageNumber = Number(route.request().url().split("/").pop());
      if (pageNumber === 9) await page9Gate;
      await route.fulfill({ contentType: "image/jpeg", body: landscape });
    });

    await page.goto(`/chat/channel/${channelId}`);
    await page.getByTestId(`chat-message-attachment-document-${attachmentId}`).click();
    const canvas = page.getByRole("region", { name: "Páginas do documento" });
    await expect(canvas.getByRole("img", { name: "Página 1", exact: true })).toBeVisible();

    // Scroll near page 10 first so it mounts, then align its top edge with the viewport top
    // so page 9 is strictly above scrollTop (page9Bottom <= scrollTop).
    await canvas.evaluate((el) => {
      const stage = el.querySelector('[data-testid="pdf-virtual-stage"]')!;
      const total = stage.getBoundingClientRect().height;
      el.scrollTop = Math.floor((total / 20) * 9.5);
    });
    const anchor = canvas.locator('[data-pdf-page="10"]');
    const page9 = canvas.locator('[data-pdf-page="9"]');
    await expect(anchor).toBeAttached();
    await expect(page9).toBeAttached();
    await canvas.evaluate((el) => {
      const p10 = el.querySelector<HTMLElement>('[data-pdf-page="10"]')!;
      const paddingTop = Number.parseFloat(getComputedStyle(el).paddingTop) || 0;
      el.scrollTop = paddingTop + p10.offsetTop;
    });

    const page10Img = canvas.getByRole("img", { name: "Página 10", exact: true });
    await expect(page10Img).toBeVisible();
    await expect
      .poll(() =>
        page10Img.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true);

    const beforeTop = (await anchor.boundingBox())!.y;
    const beforePage9Height = (await page9.boundingBox())!.height;

    releasePage9();
    const page9Img = canvas.getByRole("img", { name: "Página 9", exact: true });
    await expect(page9Img).toBeAttached();
    await expect
      .poll(() =>
        page9Img.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true);
    await expect
      .poll(async () => (await page9.boundingBox())!.height)
      .toBeLessThan(beforePage9Height - 100);

    const afterTop = (await anchor.boundingBox())!.y;
    expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(2);
  });
});
