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
  ihdr[8] = 8;
  ihdr[9] = 2;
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

const LANDSCAPE_PNG = makePng(1600, 800, [14, 116, 144]);
const PORTRAIT_PNG = makePng(800, 1600, [109, 40, 217]);
const SMALL_PNG = makePng(64, 64, [22, 163, 74]);

async function assertImageFitsStage(
  page: import("@playwright/test").Page,
  expectedRatio: number,
  options?: { maxDim?: number; expectScale?: string },
) {
  const stage = page.getByTestId("attachment-image-renderer");
  const img = stage.locator("img");
  await expect(stage).toBeVisible();
  await expect(stage).toHaveAttribute("data-fit-mode", "fit");
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
  if (options?.expectScale) {
    await expect(stage).toHaveAttribute("data-fit-scale", options.expectScale);
  }
  const metrics = await stage.evaluate((el) => {
    const imgEl = el.querySelector("img") as HTMLImageElement;
    const s = el.getBoundingClientRect();
    const i = imgEl.getBoundingClientRect();
    return {
      stageWidth: s.width,
      stageHeight: s.height,
      stageLeft: s.left,
      stageRight: s.right,
      stageTop: s.top,
      stageBottom: s.bottom,
      stageBg: getComputedStyle(el).backgroundColor,
      imgWidth: i.width,
      imgHeight: i.height,
      imgLeft: i.left,
      imgRight: i.right,
      imgTop: i.top,
      imgBottom: i.bottom,
    };
  });

  // Entire image lies inside the stage with zero crop or overflow.
  expect(metrics.imgLeft).toBeGreaterThanOrEqual(metrics.stageLeft - 1);
  expect(metrics.imgRight).toBeLessThanOrEqual(metrics.stageRight + 1);
  expect(metrics.imgTop).toBeGreaterThanOrEqual(metrics.stageTop - 1);
  expect(metrics.imgBottom).toBeLessThanOrEqual(metrics.stageBottom + 1);

  // Image is centered on both axes and stage uses transparent backdrop (no inner black box).
  const stageCenterX = (metrics.stageLeft + metrics.stageRight) / 2;
  const imgCenterX = (metrics.imgLeft + metrics.imgRight) / 2;
  const stageCenterY = (metrics.stageTop + metrics.stageBottom) / 2;
  const imgCenterY = (metrics.imgTop + metrics.imgBottom) / 2;
  expect(Math.abs(imgCenterX - stageCenterX)).toBeLessThan(2);
  expect(Math.abs(imgCenterY - stageCenterY)).toBeLessThan(2);
  expect(metrics.stageBg).toBe("rgba(0, 0, 0, 0)");

  // Exact aspect ratio preserved.
  expect(Math.abs(metrics.imgWidth / metrics.imgHeight - expectedRatio)).toBeLessThan(0.03);
  if (options?.maxDim !== undefined) {
    expect(metrics.imgWidth).toBeLessThanOrEqual(options.maxDim + 0.5);
    expect(metrics.imgHeight).toBeLessThanOrEqual(options.maxDim + 0.5);
  }
}

test("opens landscape, portrait, and small images fully fitted without crop or upscaling", async ({
  page,
}, info) => {
  const id = uniqueId(info, "viewer-fit-desktop");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Viewer",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "fit-land",
            filename: "landscape.png",
            content_type: "image/png",
            size: LANDSCAPE_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
          {
            id: "fit-port",
            filename: "portrait.png",
            content_type: "image/png",
            size: PORTRAIT_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
          {
            id: "fit-small",
            filename: "small.png",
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
    "fit-land": LANDSCAPE_PNG,
    "fit-port": PORTRAIT_PNG,
    "fit-small": SMALL_PNG,
  };
  await page.route("**/api/files/attachments/*/preview", (route) => {
    const match = route
      .request()
      .url()
      .match(/attachments\/([^/]+)\/preview/);
    return route.fulfill({
      status: 200,
      contentType: "image/png",
      body: (match && byId[match[1]]) || SMALL_PNG,
    });
  });
  await page.route("**/api/files/attachments/*/content", (route) => {
    const match = route
      .request()
      .url()
      .match(/attachments\/([^/]+)\/content/);
    return route.fulfill({
      status: 200,
      contentType: "image/png",
      body: (match && byId[match[1]]) || SMALL_PNG,
    });
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/chat/channel/${id}`);

  // Landscape fits and recalculates on viewport resize.
  await page.getByRole("button", { name: "Ampliar landscape.png" }).click();
  await assertImageFitsStage(page, 2.0);
  await page.setViewportSize({ width: 760, height: 540 });
  await assertImageFitsStage(page, 2.0);
  await page.keyboard.press("Escape");

  // Portrait fits completely inside resized viewport.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Ampliar portrait.png" }).click();
  await assertImageFitsStage(page, 0.5);
  await page.keyboard.press("Escape");

  // Small 64x64 image stays at native size (scale 1, never upscaled).
  await page.getByRole("button", { name: "Ampliar small.png" }).click();
  await assertImageFitsStage(page, 1.0, { maxDim: 64, expectScale: "1" });
  await page.keyboard.press("Escape");
});

test("fits large portrait image inside mobile viewport without overflow or crop", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = uniqueId(info, "viewer-fit-mobile");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Mobile",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "mob-port",
            filename: "mobile-portrait.png",
            content_type: "image/png",
            size: PORTRAIT_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/files/attachments/mob-port/preview", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PORTRAIT_PNG }),
  );
  await page.route("**/api/files/attachments/mob-port/content", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PORTRAIT_PNG }),
  );

  await page.goto(`/chat/channel/${id}`);
  await page.getByRole("button", { name: "Ampliar mobile-portrait.png" }).click();
  await assertImageFitsStage(page, 0.5);
});
