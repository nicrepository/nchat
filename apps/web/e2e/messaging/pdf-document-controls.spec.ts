import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  uniqueId,
} from "../helpers/messagingApi";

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

async function openMixedPdf(page: Page, testInfo: TestInfo, prefix: string, totalPages = 16) {
  const channelId = uniqueId(testInfo, prefix);
  const attachmentId = prefix;
  const scenario = createScenario({
    kind: "channel",
    targetId: channelId,
    targetName: "Controles PDF",
    messages: [
      makeMessage({
        id: `${channelId}-m1`,
        body_text: "Relatório com controles",
        attachments: [
          {
            id: attachmentId,
            filename: "manual.pdf",
            content_type: "application/pdf",
            size_bytes: 640_000,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);

  const portrait = await createSizedJpeg(page, 905, 1280, "#f1f5f9");
  const landscape = await createSizedJpeg(page, 1280, 720, "#fef3c7");
  const pagesMeta = Array.from({ length: totalPages }, (_, i) =>
    i % 2 === 0
      ? { number: i + 1, width: 905, height: 1280 }
      : { number: i + 1, width: 1280, height: 720 },
  );

  let originalContentRequests = 0;
  const base = `**/api/files/attachments/${attachmentId}`;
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
  await page.route(`${base}/document-preview/pages/*`, (route) => {
    const pageNumber = Number(route.request().url().split("/").pop());
    return route.fulfill({
      contentType: "image/jpeg",
      body: pageNumber % 2 === 1 ? portrait : landscape,
    });
  });

  await page.goto(`/chat/channel/${channelId}`);
  await page.getByTestId(`chat-message-attachment-document-${attachmentId}`).click();
  const canvas = page.getByRole("region", { name: "Páginas do documento" });
  const rail = page.getByRole("toolbar", { name: "Controles do documento" });
  await expect(rail).toBeVisible();
  await expect(canvas.getByRole("img", { name: "Página 1", exact: true })).toBeVisible();
  return { canvas, rail, originalContentRequests: () => originalContentRequests };
}

test.describe("PDF counter, rail, and zoom controls (#1207)", () => {
  test("desktop rail navigates, jumps with validation, fits page, and keeps page stable across zoom", async ({
    page,
  }, testInfo: TestInfo) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const { canvas, rail, originalContentRequests } = await openMixedPdf(
      page,
      testInfo,
      "pdf-rail-desktop",
    );

    // Rail sits on the right without overlapping the centered PDF page.
    const page1Box = (await canvas.locator('[data-pdf-page="1"]').boundingBox())!;
    const railBox = (await rail.boundingBox())!;
    expect(page1Box.x + page1Box.width).toBeLessThanOrEqual(railBox.x - 4);

    // Step forward and back with rail arrows.
    await rail.getByRole("button", { name: "Próxima página" }).click();
    await expect(page.getByText("Página 2 de 16")).toBeVisible();
    await rail.getByRole("button", { name: "Página anterior" }).click();
    await expect(page.getByText("Página 1 de 16")).toBeVisible();

    // Direct page jump: invalid value shows inline error; Escape closes only the popover.
    const counter = rail.getByRole("button", { name: "Página 1 de 16. Ir para página" });
    await counter.click();
    const input = rail.getByRole("textbox", { name: "Ir para página" });
    await input.fill("99");
    await rail.getByRole("button", { name: "Ir", exact: true }).click();
    await expect(rail.getByRole("alert")).toContainText("Digite um número entre 1 e 16.");
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(canvas).toBeVisible();

    // Valid jump to portrait page 11.
    await counter.click();
    await rail.getByRole("textbox", { name: "Ir para página" }).fill("11");
    await rail.getByRole("button", { name: "Ir", exact: true }).click();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();
    await expect(canvas.getByRole("img", { name: "Página 11", exact: true })).toBeInViewport();

    // Zoom in/out buttons and keyboard shortcuts preserve dominant page 11.
    await rail.getByRole("button", { name: "Aumentar zoom" }).click();
    await expect(rail.getByRole("button", { name: "Opções de zoom (125%)" })).toBeVisible();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();

    await page.keyboard.press("+");
    await expect(rail.getByRole("button", { name: "Opções de zoom (150%)" })).toBeVisible();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();

    await page.keyboard.press("-");
    await expect(rail.getByRole("button", { name: "Opções de zoom (125%)" })).toBeVisible();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();

    // Fit-page shrinks portrait page 11 so its entire height fits inside the viewport.
    await rail.getByRole("button", { name: /Opções de zoom/ }).click();
    await rail.getByRole("menuitemradio", { name: "Ajustar à página" }).click();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();
    const canvasBox = (await canvas.boundingBox())!;
    const fittedBox = (await canvas.locator('[data-pdf-page="11"]').boundingBox())!;
    expect(fittedBox.height).toBeLessThanOrEqual(canvasBox.height);

    // Keyboard 0 resets back to fit-width (100%).
    await page.keyboard.press("0");
    await expect(rail.getByRole("button", { name: "Opções de zoom (100%)" })).toBeVisible();
    await expect(page.getByText("Página 11 de 16")).toBeVisible();
    expect(originalContentRequests()).toBe(0);
  });

  test.describe("mobile bottom pill", () => {
    test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });

    test("renders inside viewport without horizontal overflow and supports jump and zoom taps", async ({
      page,
    }, testInfo: TestInfo) => {
      const { canvas, rail } = await openMixedPdf(page, testInfo, "pdf-rail-mobile", 10);
      const railBox = (await rail.boundingBox())!;
      expect(railBox.x).toBeGreaterThanOrEqual(0);
      expect(railBox.x + railBox.width).toBeLessThanOrEqual(320);
      expect(railBox.y + railBox.height).toBeLessThanOrEqual(640);
      expect(await canvas.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

      await rail.getByRole("button", { name: "Página 1 de 10. Ir para página" }).tap();
      await rail.getByRole("textbox", { name: "Ir para página" }).fill("5");
      await rail.getByRole("button", { name: "Ir", exact: true }).tap();
      await expect(page.getByText("Página 5 de 10")).toBeVisible();

      await rail.getByRole("button", { name: "Aumentar zoom" }).tap();
      await expect(rail.getByRole("button", { name: "Opções de zoom (125%)" })).toBeVisible();
      await expect(page.getByText("Página 5 de 10")).toBeVisible();
    });
  });
});
