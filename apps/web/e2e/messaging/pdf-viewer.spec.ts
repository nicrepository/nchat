import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";

async function openPdf(page: Page, id: string) {
  const scenario = createScenario({
    kind: "channel",
    targetId: id,
    targetName: "Documentos",
    messages: [
      makeMessage({
        id: `${id}-m1`,
        body_text: "Prévia para leitura",
        attachments: [
          {
            id: "pdf-pages",
            filename: "relatorio.pdf",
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
  const jpeg = await readFile(
    new URL(
      "../../../../services/file-service/internal/filepolicy/testdata/image.jpg",
      import.meta.url,
    ),
  );
  const base = "**/api/files/attachments/pdf-pages";
  const requested: number[] = [];
  let originals = 0;
  await page.route(`${base}/content`, (route) => {
    originals++;
    return route.abort();
  });
  await page.route(`${base}/document-preview`, (route) =>
    route.fulfill({
      json: {
        data: {
          attachmentId: "pdf-pages",
          kind: "pages",
          pageCount: 8,
          labels: Array.from({ length: 8 }, (_, i) => `Página ${i + 1}`),
        },
      },
    }),
  );
  await page.route(`${base}/document-preview/pages/*`, (route) => {
    const number = Number(route.request().url().split("/").pop());
    requested.push(number);
    return route.fulfill({ contentType: "image/jpeg", body: jpeg });
  });
  await page.goto(`/chat/channel/${id}`);
  const trigger = page.getByTestId("chat-message-attachment-document-pdf-pages");
  await trigger.click();
  const canvas = page.getByRole("region", { name: "Páginas do documento" });
  const image = (number: number) =>
    canvas.getByRole("img", { name: `Página ${number}`, exact: true });
  await expect(image(1)).toBeInViewport();
  await expect
    .poll(() => image(1).evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  return { canvas, image, trigger, requested, originals: () => originals };
}

test("reads consecutive PDF pages by wheel and keyboard and keeps the original private", async ({
  page,
}, info) => {
  const { canvas, image, trigger, requested, originals } = await openPdf(
    page,
    uniqueId(info, "pdf-scroll"),
  );
  await expect(image(2)).toBeAttached();
  expect(requested).not.toContain(8);
  const first = (await image(1).boundingBox())!;
  const second = (await image(2).boundingBox())!;
  expect(second.y - first.y - first.height).toBeCloseTo(16);
  expect(first.width).toBeLessThanOrEqual(960);
  await canvas.hover();
  await page.mouse.wheel(0, first.height - 80);
  await expect(image(2)).toBeInViewport();
  await expect(image(1)).toBeInViewport();
  await expect(page.getByText("Página 2 de 8")).toBeVisible();
  await page.getByRole("button", { name: "Página anterior" }).click();
  await expect.poll(() => canvas.evaluate((el) => el.scrollTop)).toBe(0);
  await page.getByRole("button", { name: "Próxima página" }).click();
  await expect(image(2)).toBeInViewport();
  await canvas.focus();
  await page.keyboard.press("End");
  await expect(image(8)).toBeInViewport();
  await expect(page.getByText("Página 8 de 8")).toBeVisible();
  await page.getByRole("button", { name: "Aumentar zoom" }).click();
  await expect(page.getByText("125%")).toBeVisible();
  await expect(image(8)).toBeInViewport();
  await canvas.focus();
  await page.keyboard.press("Home");
  await expect(image(1)).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  expect(originals()).toBe(0);
});

test("keeps the document open when a page is denied and retries only on demand", async ({
  page,
}, info) => {
  const { canvas, image, originals } = await openPdf(page, uniqueId(info, "pdf-denied"));
  let calls = 0;
  await page.route("**/api/files/attachments/pdf-pages/document-preview/pages/8", (route) => {
    calls++;
    return route.fulfill({ status: 403 });
  });
  await canvas.focus();
  await page.keyboard.press("End");
  await expect(canvas.getByRole("alert")).toContainText("Não foi possível carregar a página 8.");
  await expect(image(8)).toHaveCount(0);
  expect(calls).toBe(1);
  await page.unroute("**/api/files/attachments/pdf-pages/document-preview/pages/8");
  await canvas.getByRole("button", { name: "Tentar novamente" }).click();
  await expect(canvas).toBeFocused();
  await expect(image(8)).toBeInViewport();
  expect(originals()).toBe(0);
});

test.describe("mobile PDF", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 }, reducedMotion: "reduce" });
  test("fits the reading area and scrolls with a vertical swipe", async ({ page }, info) => {
    const { canvas, image } = await openPdf(page, uniqueId(info, "pdf-touch"));
    await expect(image(2)).toBeInViewport();
    expect(await canvas.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 160, y: 550 }],
    });
    for (const y of [480, 410, 340, 270, 200]) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: 160, y }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(image(1)).not.toBeInViewport();
    await expect(canvas).toBeVisible();
    await expect(page.getByText("Página 1 de 8")).toHaveCount(0);
  });
});
