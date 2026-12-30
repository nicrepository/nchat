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

/** A conversation with one document. Returns the address to open and the routes' base. */
async function installDocument(
  page: Page,
  testInfo: TestInfo,
  document: Pick<PreviewDocument, "id" | "filename" | "contentType">,
  { size = 640_000, previewStatus = "ready" } = {},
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
              size,
              status: "clean",
              preview_status: previewStatus,
            },
          ],
        }),
      ],
    }),
  );
  const base = `**/api/files/attachments/${document.id}`;
  const requests = { original: 0 };
  await page.route(`${base}/content`, (route) => {
    requests.original += 1;
    return route.abort();
  });
  const open = async () => {
    await page.goto(`/chat/channel/${channelId}`);
    // The first page of a document, or the button when there is no page to show.
    await page
      .getByRole("button", { name: `Visualizar ${document.filename}` })
      .first()
      .click();
    return page.getByRole("dialog", { name: document.filename });
  };
  return { base, requests, open };
}

/** Opens a conversation with one document and serves its preview. */
export async function openDocumentPreview(
  page: Page,
  testInfo: TestInfo,
  document: PreviewDocument,
) {
  const { base, requests, open } = await installDocument(page, testInfo, document);
  const size = document.size ?? A4;
  const images = await Promise.all(
    document.pages.map((lines) => drawPage(page, lines.flat(), size)),
  );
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

  const viewer = await open();
  await expect(viewer.getByRole("img", { name: /^(Página|Slide) 1$/ })).toBeVisible();
  return { viewer, requests };
}

export interface PreviewSheet {
  name: string;
  rows: string[][];
  truncatedRows?: boolean;
  truncatedColumns?: boolean;
  unreadable?: boolean;
}

export interface PreviewWorkbook {
  id: string;
  filename: string;
  sheets: PreviewSheet[];
  /** Tabs in the original, when it has more than the preview. */
  sourceSheets?: number;
  /** The status of a tab, when it is not 200. */
  sheetStatus?: (sheet: number) => number;
}

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** "A", "Z", "AA"… */
export function columnLetters(index: number): string {
  const last = String.fromCharCode(65 + (index % 26));
  return index < 26 ? last : columnLetters(Math.floor(index / 26) - 1) + last;
}

/** Opens a conversation with one spreadsheet and serves it as the server does. */
export async function openSheetPreview(page: Page, testInfo: TestInfo, workbook: PreviewWorkbook) {
  const { sheets, sourceSheets = sheets.length } = workbook;
  const csv = workbook.filename.endsWith(".csv");
  const { base, requests, open } = await installDocument(page, testInfo, {
    ...workbook,
    contentType: csv ? "text/csv" : XLSX,
  });
  await page.route(`${base}/document-preview`, (route) =>
    route.fulfill({
      json: {
        data: {
          attachmentId: workbook.id,
          kind: "sheets",
          pageCount: sheets.length,
          labels: sheets.map((_, index) => `Planilha ${index + 1}`),
        },
      },
    }),
  );
  const loaded: number[] = [];
  await page.route(`${base}/document-preview/pages/*`, (route) => {
    const number = Number(route.request().url().split("/").pop());
    loaded.push(number);
    const status = workbook.sheetStatus?.(number) ?? 200;
    if (status !== 200) return route.fulfill({ status, json: { error: { code: "unavailable" } } });
    const {
      rows,
      truncatedRows = false,
      truncatedColumns = false,
      unreadable,
    } = sheets[number - 1];
    const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
    return route.fulfill({
      contentType: "application/vnd.nchat.preview-sheet+json",
      body: JSON.stringify({
        ...(number === 1 && !csv && { sheets: sheets.map(({ name }) => name), sourceSheets }),
        ...(unreadable && { unreadable }),
        columns: Array.from({ length: width }, (_, index) => columnLetters(index)),
        rows,
        truncatedRows,
        truncatedColumns,
        totalRowsRead: rows.length,
      }),
    });
  });

  const viewer = await open();
  await expect(viewer.getByRole("grid")).toBeVisible();
  return { viewer, requests, loaded };
}

export interface TextFile {
  id: string;
  filename: string;
  contentType?: string;
  content: string | Buffer;
  /** The answers of the first requests, before the file is served. */
  refusals?: number;
}

/** Opens a conversation with one text file and serves its original, as the server does. */
export async function openTextFile(page: Page, testInfo: TestInfo, file: TextFile) {
  const { contentType = "text/plain", content } = file;
  const body = Buffer.from(content);
  const { base, open } = await installDocument(
    page,
    testInfo,
    { ...file, contentType },
    { size: body.length, previewStatus: "blocked" },
  );
  const ranges = new Set<string | undefined>();
  let refusals = file.refusals ?? 0;
  await page.route(`${base}/content`, (route) => {
    const range = route.request().headers()["range"];
    ranges.add(range);
    if (refusals > 0) {
      refusals -= 1;
      return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
    }
    const end = Number(range?.split("-")[1]) + 1 || body.length;
    return route.fulfill({
      status: 206,
      contentType,
      headers: { "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff" },
      body: body.subarray(0, end),
    });
  });
  const dialog = await open();
  return { dialog, text: dialog.getByRole("region", { name: "Conteúdo do arquivo" }), ranges };
}
