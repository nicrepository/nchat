import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const LANDSCAPE_PNG = makePng(320, 160, [14, 116, 144]);
const PORTRAIT_PNG = makePng(160, 320, [109, 40, 217]);
const SMALL_PNG = makePng(64, 64, [22, 163, 74]);

test("preserves image proportions without black letterbox bars or upscaling small images", async ({
  page,
}, info) => {
  const id = uniqueId(info, "inline-proportions");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Design",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        body_text: "Mockup horizontal",
        attachments: [
          {
            id: "img-land",
            filename: "landscape.png",
            content_type: "image/png",
            size: LANDSCAPE_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
      makeMessage({
        id: `${id}-m2`,
        body_text: "Captura vertical",
        attachments: [
          {
            id: "img-port",
            filename: "portrait.png",
            content_type: "image/png",
            size: PORTRAIT_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
      makeMessage({
        id: `${id}-m3`,
        body_text: "Ícone pequeno",
        attachments: [
          {
            id: "img-small",
            filename: "icon.png",
            content_type: "image/png",
            size: SMALL_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  const byId: Record<string, Buffer> = {
    "img-land": LANDSCAPE_PNG,
    "img-port": PORTRAIT_PNG,
    "img-small": SMALL_PNG,
  };
  await page.route("**/api/files/attachments/*/preview", (route) => {
    const match = route
      .request()
      .url()
      .match(/attachments\/([^/]+)\/preview/);
    const body = match ? byId[match[1]] : undefined;
    return route.fulfill({ status: 200, contentType: "image/png", body: body ?? SMALL_PNG });
  });
  await page.route("**/api/files/attachments/*/content", (route) => {
    const match = route
      .request()
      .url()
      .match(/attachments\/([^/]+)\/content/);
    const body = match ? byId[match[1]] : undefined;
    return route.fulfill({ status: 200, contentType: "image/png", body: body ?? SMALL_PNG });
  });

  await page.goto(`/chat/channel/${id}`);

  const checkImage = async (testId: string, expectedRatio: number, maxDim?: number) => {
    const trigger = page.getByTestId(testId);
    const img = trigger.locator("img");
    await expect(img).toBeVisible();
    await expect
      .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    const metrics = await img.evaluate((el: HTMLImageElement) => {
      const rect = el.getBoundingClientRect();
      const box = el.closest(".chat-msg-area__attachment-preview") as HTMLElement;
      return {
        width: rect.width,
        height: rect.height,
        objectFit: getComputedStyle(el).objectFit,
        boxBg: getComputedStyle(box).backgroundColor,
      };
    });
    expect(metrics.objectFit).toBe("contain");
    expect(metrics.boxBg).not.toBe("rgb(0, 0, 0)");
    expect(Math.abs(metrics.width / metrics.height - expectedRatio)).toBeLessThan(0.05);
    if (maxDim !== undefined) {
      expect(metrics.width).toBeLessThanOrEqual(maxDim + 1);
      expect(metrics.height).toBeLessThanOrEqual(maxDim + 1);
    }
  };

  await checkImage("chat-message-attachment-image-img-land", 2.0);
  await checkImage("chat-message-attachment-image-img-port", 0.5);
  await checkImage("chat-message-attachment-image-img-small", 1.0, 64);

  const trigger = page.getByRole("button", { name: "Ampliar portrait.png" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "portrait.png" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("#Design")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("opens format cards in the unified viewer shell and keeps WebP lazy on timeline", async ({
  page,
}, info) => {
  const id = uniqueId(info, "inline-formats");
  const webpContentCalls: string[] = [];
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Arquivos",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        body_text: "Relatório pronto",
        attachments: [
          {
            id: "doc-pdf",
            filename: "relatorio.pdf",
            content_type: "application/pdf",
            size: 10240,
            status: "clean",
            preview_status: "ready",
          },
          {
            id: "img-webp",
            filename: "banner.webp",
            content_type: "image/webp",
            size: 4096,
            status: "clean",
            preview_status: "unsupported",
          },
          {
            id: "file-eml",
            filename: "convite.eml",
            content_type: "message/rfc822",
            size: 512,
            status: "clean",
            preview_status: "unsupported",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/files/attachments/doc-pdf/document-preview", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { attachmentId: "doc-pdf", kind: "pages", pageCount: 1, labels: ["Capa"] },
      }),
    }),
  );
  await page.route("**/api/files/attachments/doc-pdf/document-preview/pages/1", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PORTRAIT_PNG }),
  );
  await page.route("**/api/files/attachments/img-webp/content", (route) => {
    webpContentCalls.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "image/png", body: LANDSCAPE_PNG });
  });
  await page.route("**/api/files/attachments/file-eml/content", (route) =>
    route.fulfill({ status: 200, contentType: "message/rfc822", body: "From: a@example.com" }),
  );

  await page.goto(`/chat/channel/${id}`);

  // PDF card cover uses neutral backdrop (no artificial black background) and opens unified shell.
  const pdfCover = page.getByTestId("chat-message-attachment-document-doc-pdf");
  await expect(pdfCover).toBeVisible();
  const pdfBg = await pdfCover.evaluate((el) => {
    const box = el.closest(".chat-msg-area__attachment-preview") as HTMLElement;
    return getComputedStyle(box).backgroundColor;
  });
  expect(pdfBg).not.toBe("rgb(0, 0, 0)");
  await pdfCover.click();
  await expect(page.getByRole("dialog", { name: "relatorio.pdf" })).toBeVisible();
  await page.keyboard.press("Escape");

  // WebP triggers zero content requests on timeline, then loads on demand inside AttachmentLightbox.
  expect(webpContentCalls).toHaveLength(0);
  await page.getByRole("button", { name: "Visualizar banner.webp" }).click();
  const webpDialog = page.getByRole("dialog", { name: "banner.webp" });
  await expect(webpDialog).toBeVisible();
  // Dev mode wraps App in React StrictMode, which aborts and re-runs the mount fetch once.
  await expect.poll(() => webpContentCalls.length).toBeGreaterThanOrEqual(1);
  await expect(webpDialog.locator(".attachment-lightbox__img")).toBeVisible();
  await page.keyboard.press("Escape");

  // An unsupported e-mail exposes "Detalhes" (never "Visualizar") and opens fallback viewer with safe download.
  await expect(page.getByRole("button", { name: "Visualizar convite.eml" })).toHaveCount(0);
  await page.getByRole("button", { name: "Detalhes de convite.eml" }).click();
  const fallbackDialog = page.getByRole("dialog", { name: "convite.eml" });
  await expect(
    fallbackDialog.getByText("Não é possível visualizar este formato no NChat."),
  ).toBeVisible();
  expect(await fallbackDialog.textContent()).not.toMatch(/https?:\/\//i);
  const downloadPromise = page.waitForEvent("download");
  await fallbackDialog.getByRole("button", { name: "Baixar arquivo" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("convite.eml");
});

test("shows coherent lifecycle states and retries failed document previews", async ({
  page,
}, info) => {
  const id = uniqueId(info, "inline-states");
  let regenerated = 0;
  let contentCalls = 0;
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Estados",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "att-scan",
            filename: "pendente.pdf",
            content_type: "application/pdf",
            size: 1024,
            status: "pending_scan",
            preview_status: "pending",
          },
          {
            id: "att-blocked",
            filename: "bloqueado.pdf",
            content_type: "application/pdf",
            size: 1024,
            status: "rejected",
            preview_status: "unsupported",
          },
          {
            id: "att-sheet-pending",
            filename: "metas.xlsx",
            content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 2048,
            status: "clean",
            preview_status: "pending",
          },
          {
            id: "att-failed",
            filename: "falhou.pdf",
            content_type: "application/pdf",
            size: 3072,
            status: "clean",
            preview_status: "failed",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/files/attachments/*/content", (route) => {
    contentCalls += 1;
    return route.fulfill({ status: 403, body: "" });
  });
  await page.route("**/api/files/attachments/att-failed/document-preview/regenerate", (route) => {
    regenerated += 1;
    return route.fulfill({ status: 204 });
  });

  await page.goto(`/chat/channel/${id}`);

  await expect(page.getByTestId("chat-message-attachment-status-att-scan")).toHaveText(
    "Verificando arquivo…",
  );
  await expect(page.getByTestId("chat-message-attachment-download-att-scan")).toHaveCount(0);
  await expect(page.getByTestId("chat-message-attachment-status-att-blocked")).toHaveText(
    "Bloqueado pela verificação de segurança",
  );
  await expect(page.getByTestId("chat-message-attachment-download-att-blocked")).toHaveCount(0);
  expect(contentCalls).toBe(0);

  // Pending spreadsheet renders calm status text with zero tall image skeleton.
  const sheetCard = page.getByTestId("chat-message-attachment-att-sheet-pending");
  await expect(sheetCard.getByText("Preparando visualização…")).toBeVisible();
  await expect(
    page.getByTestId("chat-message-attachment-document-loading-att-sheet-pending"),
  ).toHaveCount(0);

  // Failed document preview exposes retry action wired to regenerate endpoint.
  await page.getByRole("button", { name: "Tentar novamente" }).click();
  await expect.poll(() => regenerated).toBe(1);
});

test("keeps inline attachment cards responsive without horizontal overflow on mobile", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = uniqueId(info, "inline-mobile");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Mobile",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "mob-img",
            filename: "super-wide-screenshot-with-long-name.png",
            content_type: "image/png",
            size: LANDSCAPE_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
          {
            id: "mob-pdf",
            filename: "contrato-anual-muito-extenso-para-validar-truncamento.pdf",
            content_type: "application/pdf",
            size: 20480,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/files/attachments/mob-img/preview", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: LANDSCAPE_PNG }),
  );
  await page.route("**/api/files/attachments/mob-pdf/document-preview/pages/1", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PORTRAIT_PNG }),
  );

  await page.goto(`/chat/channel/${id}`);
  await expect(page.getByTestId("chat-message-attachment-image-mob-img")).toBeVisible();
  await expect(page.getByTestId("chat-message-attachment-document-mob-pdf")).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByRole("button", { name: /Baixar contrato-anual/ })).toBeVisible();
});
