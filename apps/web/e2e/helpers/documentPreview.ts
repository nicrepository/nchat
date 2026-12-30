import { expect, type Page, type TestInfo } from "@playwright/test";

import { createScenario, installMessagingMocks, makeMessage, uniqueId } from "./messagingApi";

/** Text drawn on a page, in ten-thousandths of the page, as the server places it. */
export interface PageRun {
  t: string;
  b: [number, number, number, number];
  j?: boolean;
}

export interface PreviewDocument {
  id: string;
  filename: string;
  contentType: string;
  /** One entry per page; each page is its lines. */
  pages: PageRun[][][];
  /** Pages in the original, when it has more than the preview. */
  sourcePages?: number;
  /** `null`: the preview has no text layer. */
  text?: null;
  textStatus?: () => number;
  size?: { width: number; height: number };
  /** Pages the server refuses. */
  refusedPages?: number[];
}

const A4 = { width: 905, height: 1280 };

/** One line drawn at once, `row` lines from the top. */
export function textLine(row: number, text: string): PageRun[] {
  return [{ t: text, b: [1000, 800 + row * 400, text.length * 120, 200] }];
}

/** Draws each run inside its own box, so image and text layer agree. */
async function drawPage(page: Page, runs: PageRun[], size: { width: number; height: number }) {
  const base64 = await page.evaluate(
    ({ runs: drawn, width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#1f2937";
      context.textBaseline = "alphabetic";
      for (const { t, b } of drawn) {
        const [left, top, boxWidth, boxHeight] = [
          (b[0] * width) / 10_000,
          (b[1] * height) / 10_000,
          (b[2] * width) / 10_000,
          (b[3] * height) / 10_000,
        ];
        context.font = `${boxHeight}px sans-serif`;
        context.fillText(t, left, top + boxHeight * 0.8, boxWidth);
      }
      return canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
    },
    { runs, ...size },
  );
  return Buffer.from(base64, "base64");
}

/** Opens a conversation with one document and serves its preview. */
export async function openDocumentPreview(
  page: Page,
  testInfo: TestInfo,
  document: PreviewDocument,
) {
  const channelId = uniqueId(testInfo, document.id);
  await installMessagingMocks(
    page,
    createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Documentos",
      messages: [
        makeMessage({
          id: `${channelId}-m1`,
          body_text: "Segue o documento",
          attachments: [
            {
              id: document.id,
              filename: document.filename,
              content_type: document.contentType,
              size_bytes: 640_000,
              status: "clean",
              preview_status: "ready",
            },
          ],
        }),
      ],
    }),
  );

  const size = document.size ?? A4;
  const images = await Promise.all(
    document.pages.map((lines) => drawPage(page, lines.flat(), size)),
  );
  const base = `**/api/files/attachments/${document.id}`;
  const requests = { original: 0 };
  await page.route(`${base}/content`, (route) => {
    requests.original += 1;
    return route.abort();
  });
  await page.route(`${base}/document-preview`, (route) =>
    route.fulfill({
      json: {
        data: {
          attachmentId: document.id,
          kind: "pages",
          pageCount: images.length,
          labels: images.map((_, index) => `Página ${index + 1}`),
          pages: images.map((_, index) => ({ number: index + 1, ...size })),
          ...(document.text === null ? {} : { textLayer: true }),
        },
      },
    }),
  );
  await page.route(`${base}/document-preview/pages/*`, (route) => {
    const number = Number(route.request().url().split("/").pop());
    return document.refusedPages?.includes(number)
      ? route.fulfill({ status: 404, json: { error: { code: "not_found" } } })
      : route.fulfill({ contentType: "image/jpeg", body: images[number - 1] });
  });
  await page.route(`${base}/document-preview/text`, (route) => {
    const status = document.textStatus?.() ?? 200;
    if (status !== 200) return route.fulfill({ status, json: { error: { code: "unavailable" } } });
    return route.fulfill({
      contentType: "application/vnd.nchat.preview-text-layer+json",
      body: JSON.stringify({
        version: 1,
        sourcePages: document.sourcePages ?? document.pages.length,
        pages: document.pages,
      }),
    });
  });

  await page.goto(`/chat/channel/${channelId}`);
  await page.getByTestId(`chat-message-attachment-document-${document.id}`).click();
  const viewer = page.getByRole("dialog", { name: document.filename });
  await expect(viewer.getByRole("img", { name: /^(Página|Slide) 1$/ })).toBeVisible();
  return { viewer, requests };
}
