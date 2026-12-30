import { expect, test } from "@playwright/test";

import { openDocumentPreview, textLine, type PreviewDocument } from "../helpers/documentPreview";

const deck: PreviewDocument = {
  id: "deck",
  filename: "planejamento.pptx",
  contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  size: { width: 1280, height: 720 },
  sourcePages: 24,
  pages: Array.from({ length: 20 }, (_, index) => [textLine(2, `Etapa ${index + 1}`)]),
};

test.describe("Presentation read as slides (#1210)", () => {
  test("shows whole slides, one after the other, and counts them", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { viewer, requests } = await openDocumentPreview(page, testInfo, deck);
    const slides = viewer.getByRole("region", { name: "Slides da apresentação" });
    const rail = viewer.getByRole("toolbar", { name: "Controles do documento" });
    const area = (await slides.boundingBox())!;

    // The first slide opens whole, larger than a page of text and never blurred.
    const first = (await slides.locator('[data-pdf-page="1"]').boundingBox())!;
    expect(first.y + first.height).toBeLessThanOrEqual(area.y + area.height);
    expect(first.width).toBeGreaterThan(1100);
    expect(first.width).toBeLessThanOrEqual(1280);
    expect(first.x + first.width).toBeLessThan((await rail.boundingBox())!.x);
    await expect(rail).toContainText("1/20");

    // The next one is centred, whole, with the scroll of the same document.
    await rail.getByRole("button", { name: "Próximo slide" }).click();
    await expect(rail.getByRole("button", { name: "Slide 2 de 20. Ir para slide" })).toBeVisible();
    const second = (await slides.locator('[data-pdf-page="2"]').boundingBox())!;
    const above = second.y - area.y;
    const below = area.y + area.height - (second.y + second.height);
    expect(above).toBeGreaterThan(0);
    expect(Math.abs(above - below)).toBeLessThanOrEqual(2);

    await slides.hover();
    await page.mouse.wheel(0, second.height);
    await expect(rail.getByRole("button", { name: /^Slide 3 de 20/ })).toBeVisible();

    // The end says that the file goes on.
    await slides.press("End");
    await expect(viewer.getByRole("img", { name: "Slide 20", exact: true })).toBeInViewport();
    await expect(viewer.getByText(/os 20 primeiros slides de 24/)).toBeInViewport();
    expect(requests.original).toBe(0);
  });

  test("a search result opens on its slide", async ({ page }, testInfo) => {
    const { viewer } = await openDocumentPreview(page, testInfo, { ...deck, id: "deck-find" });
    await page.keyboard.press("ControlOrMeta+f");
    await page.getByRole("textbox", { name: "Pesquisar no documento" }).fill("etapa 17");
    await expect(viewer.locator('[data-pdf-page="17"] mark')).toBeInViewport();
    await expect(viewer.getByRole("button", { name: /^Slide 17 de 20/ })).toBeVisible();
    await expect(viewer.getByText("A pesquisa cobre os 20 primeiros slides de 24.")).toBeVisible();
  });

  test("a slide that is no longer allowed is not shown", async ({ page }, testInfo) => {
    const { viewer } = await openDocumentPreview(page, testInfo, {
      ...deck,
      id: "deck-refused",
      refusedPages: [2],
    });
    await expect(viewer.getByText("Não foi possível carregar o slide 2.")).toBeVisible();
    await expect(viewer.getByRole("img", { name: "Slide 2", exact: true })).toHaveCount(0);
    await expect(viewer.getByRole("img", { name: "Slide 3", exact: true })).toBeAttached();
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 844, height: 390 },
    { width: 820, height: 1180 },
  ]) {
    test(`fits ${viewport.width}x${viewport.height} without sideways scroll`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const { viewer } = await openDocumentPreview(page, testInfo, {
        ...deck,
        id: `deck-${viewport.width}`,
      });
      const slides = viewer.getByRole("region", { name: "Slides da apresentação" });
      const slide = (await slides.locator('[data-pdf-page="1"]').boundingBox())!;
      const area = (await slides.boundingBox())!;
      expect(await slides.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(slide.x).toBeGreaterThanOrEqual(0);
      expect(slide.x + slide.width).toBeLessThanOrEqual(viewport.width);
      expect(slide.height).toBeLessThanOrEqual(area.height);

      const rail = viewer.getByRole("toolbar", { name: "Controles do documento" });
      for (const button of await rail.getByRole("button").all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    });
  }
});
