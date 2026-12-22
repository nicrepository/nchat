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
const SMALL_PNG = makePng(64, 64, [22, 163, 74]);

test("zooms, pans only when overflowing, and resets to fit on desktop", async ({ page }, info) => {
  const id = uniqueId(info, "viewer-zoom-pan");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Zoom",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "zp-large",
            filename: "large.png",
            content_type: "image/png",
            size: LANDSCAPE_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
          {
            id: "zp-small",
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
  const byId: Record<string, Buffer> = { "zp-large": LANDSCAPE_PNG, "zp-small": SMALL_PNG };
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

  await page.getByRole("button", { name: "Ampliar large.png" }).click();
  const stage = page.getByTestId("attachment-image-renderer");
  await expect(stage).toHaveAttribute("data-fit-mode", "fit");
  await expect(stage).toHaveAttribute("data-can-pan", "false");
  await expect(page.getByRole("button", { name: "Reduzir zoom" })).toBeDisabled();

  // Dragging at fit must not move the image.
  const box = (await stage.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 80);
  await page.mouse.up();
  await expect(stage).toHaveAttribute("data-pan-x", "0");
  await expect(stage).toHaveAttribute("data-pan-y", "0");

  // Double-click zooms to 2x and enables conditional pan.
  await page.mouse.dblclick(cx, cy);
  await expect(stage).toHaveAttribute("data-fit-mode", "zoomed");
  await expect(stage).toHaveAttribute("data-zoom", "2");
  await expect(stage).toHaveAttribute("data-can-pan", "true");
  await expect(page.getByRole("button", { name: "Ajustar à tela" })).toBeVisible();

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 140, cy + 60);
  await page.mouse.up();
  const panX = Number(await stage.getAttribute("data-pan-x"));
  expect(panX).toBeGreaterThan(0);

  // Reset via button.
  await page.getByRole("button", { name: "Ajustar à tela" }).click();
  await expect(stage).toHaveAttribute("data-fit-mode", "fit");
  await expect(stage).toHaveAttribute("data-pan-x", "0");

  // Zoom via "+" and reset via "0" shortcut.
  await page.getByRole("button", { name: "Aumentar zoom" }).click();
  await expect(stage).toHaveAttribute("data-zoom", "1.5");
  await page.keyboard.press("0");
  await expect(stage).toHaveAttribute("data-zoom", "1");
  await page.keyboard.press("Escape");

  // Small 64x64 image zoomed to 2x (128x128) still fits -> cannot pan.
  await page.getByRole("button", { name: "Ampliar small.png" }).click();
  await expect(stage).toHaveAttribute("data-fit-mode", "fit");
  await page.getByRole("button", { name: "Aumentar zoom" }).click();
  await page.getByRole("button", { name: "Aumentar zoom" }).click();
  await expect(stage).toHaveAttribute("data-zoom", "2");
  await expect(stage).toHaveAttribute("data-can-pan", "false");
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 80);
  await page.mouse.up();
  await expect(stage).toHaveAttribute("data-pan-x", "0");
});

test("keeps zoom controls usable without horizontal overflow on mobile", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = uniqueId(info, "viewer-zoom-mobile");
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Mobile",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        attachments: [
          {
            id: "mob-land",
            filename: "mobile.png",
            content_type: "image/png",
            size: LANDSCAPE_PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/files/attachments/mob-land/preview", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: LANDSCAPE_PNG }),
  );
  await page.route("**/api/files/attachments/mob-land/content", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: LANDSCAPE_PNG }),
  );

  await page.goto(`/chat/channel/${id}`);
  await page.getByRole("button", { name: "Ampliar mobile.png" }).click();
  const stage = page.getByTestId("attachment-image-renderer");
  await expect(stage).toBeVisible();

  await page.getByRole("button", { name: "Aumentar zoom" }).click();
  await expect(stage).toHaveAttribute("data-zoom", "1.5");
  await expect(page.getByRole("button", { name: "Ajustar à tela" })).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
