import { expect, test, type Page } from "@playwright/test";

import { openDocumentPreview, textLine, type PreviewDocument } from "../helpers/documentPreview";

const FIND = "Pesquisar no documento";

const report: PreviewDocument = {
  id: "text-report",
  filename: "contrato.pdf",
  contentType: "application/pdf",
  pages: [
    [
      textLine(0, "Contrato de prestacao de servico"),
      // Two pieces drawn apart on one line, as in a table.
      [
        { t: "Valor", b: [1000, 1200, 700, 200] },
        { t: "R$ 1.200", b: [6000, 1200, 1100, 200] },
      ],
      textLine(2, "O servico comeca em janeiro"),
    ],
    [textLine(0, "Clausula segunda")],
    // Enough pages for the last one not to be mounted while the first is read.
    ...Array.from({ length: 9 }, (_, index) => [textLine(0, `Anexo ${index + 1}`)]),
    [
      textLine(20, "Rescisão do contrato"),
      textLine(21, "O fornecedor pode encer-"),
      textLine(22, "<img src=x onerror=alert(1)>"),
    ],
  ],
};

const selectedText = (page: Page) => page.evaluate(() => window.getSelection()?.toString() ?? "");

/** Opens the find bar with the keyboard and types. */
async function find(page: Page, query: string) {
  await page.keyboard.press("ControlOrMeta+f");
  const field = page.getByRole("textbox", { name: FIND });
  await expect(field).toBeFocused();
  await field.fill(query);
  return field;
}

test.describe("Text and search inside a PDF (#1208)", () => {
  test("finds without accents, walks the results across pages and closes in order", async ({
    page,
  }, testInfo) => {
    const { viewer, requests } = await openDocumentPreview(page, testInfo, report);
    const bar = viewer.getByRole("search", { name: FIND });
    const field = await find(page, "CONTRATO");

    await expect(bar.getByText("1 de 2")).toBeVisible();
    await expect(viewer.locator("mark")).toHaveText(["Contrato"]);

    // The second result is on a page that was not even mounted.
    await page.keyboard.press("Enter");
    await expect(bar.getByText("2 de 2")).toBeVisible();
    const last = viewer.locator('[data-pdf-page="12"] mark');
    await expect(last).toBeInViewport();
    await expect(last).toHaveCSS("outline-style", "solid");
    const [markBox, barBox] = [(await last.boundingBox())!, (await bar.boundingBox())!];
    expect(markBox.y).toBeGreaterThan(barBox.y + barBox.height);

    // It wraps, in both directions.
    await page.keyboard.press("Enter");
    await expect(bar.getByText("1 de 2")).toBeVisible();
    await page.keyboard.press("Shift+Enter");
    await expect(bar.getByText("2 de 2")).toBeVisible();

    await field.fill("rescisao");
    await expect(bar.getByText("1 de 1")).toBeVisible();
    await expect(viewer.locator("mark")).toHaveText(["Rescisão"]);
    await field.fill("inexistente");
    await expect(bar.getByText("Nenhum resultado")).toBeVisible();
    await expect(bar.getByRole("button", { name: "Próximo resultado" })).toBeDisabled();

    // Escape closes the search and then the viewer.
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    await expect(viewer.locator("mark")).toHaveCount(0);
    await expect(viewer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    expect(requests.original).toBe(0);
  });

  test("text is selected with the mouse and copied with its spaces and lines", async ({
    page,
  }, testInfo) => {
    const { viewer } = await openDocumentPreview(page, testInfo, report);
    const first = (await viewer.getByText("Contrato de prestacao de servico").boundingBox())!;
    const third = (await viewer.getByText("O servico comeca em janeiro").boundingBox())!;

    await page.mouse.move(first.x + 1, first.y + first.height / 2);
    await page.mouse.down();
    // Across the empty space between the lines, which must not end the selection.
    await page.mouse.move(third.x + third.width + 60, third.y - third.height, { steps: 5 });
    await page.mouse.move(third.x + third.width - 1, third.y + third.height / 2, { steps: 5 });
    await page.mouse.up();

    expect(await selectedText(page)).toBe(
      "Contrato de prestacao de servico\nValor R$ 1.200\nO servico comeca em janeiro",
    );
  });

  test("the text sits over the word it stands for, at any zoom", async ({ page }, testInfo) => {
    const { viewer } = await openDocumentPreview(page, testInfo, report);
    const word = viewer.getByText("R$ 1.200");
    const placement = async () => {
      const pageBox = (await viewer.locator('[data-pdf-page="1"]').boundingBox())!;
      const box = (await word.boundingBox())!;
      return {
        left: (box.x - pageBox.x) / pageBox.width,
        right: (box.x + box.width - pageBox.x) / pageBox.width,
        top: (box.y - pageBox.y) / pageBox.height,
      };
    };
    for (const zoom of ["100%", "150%"]) {
      const placed = await placement();
      expect(placed.left, zoom).toBeCloseTo(0.6, 2);
      expect(placed.right, zoom).toBeCloseTo(0.71, 2);
      expect(placed.top, zoom).toBeCloseTo(0.12, 2);
      await viewer.getByRole("button", { name: /^Opções de zoom/ }).click();
      await page.getByRole("menuitemradio", { name: "150%" }).click();
      await expect(viewer.getByRole("button", { name: "Opções de zoom (150%)" })).toBeVisible();
    }
  });

  test("opening and closing the search does not move the page being read", async ({
    page,
  }, testInfo) => {
    const { viewer } = await openDocumentPreview(page, testInfo, report);
    const pages = viewer.getByRole("region", { name: "Páginas do documento" });
    await pages.evaluate((element) => {
      element.scrollTop = 3000;
    });
    const read = viewer.locator('[data-pdf-page="3"]');
    await expect(read).toBeInViewport();
    const before = (await read.boundingBox())!;

    await page.keyboard.press("ControlOrMeta+f");
    await expect(pages).toHaveCSS("padding-top", "76px");
    await expect.poll(async () => (await read.boundingBox())!.y).toBeCloseTo(before.y, 0);
    await page.keyboard.press("Escape");
    await expect(pages).toHaveCSS("padding-top", "20px");
    await expect.poll(async () => (await read.boundingBox())!.y).toBeCloseTo(before.y, 0);
    await expect(read).toHaveCSS("width", `${before.width}px`);
  });

  test("markup in the document is text and nothing runs", async ({ page }, testInfo) => {
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      return dialog.dismiss();
    });
    const { viewer } = await openDocumentPreview(page, testInfo, report);
    await find(page, "<img src=x onerror");
    await expect(viewer.getByRole("search").getByText("1 de 1")).toBeVisible();
    await expect(viewer.locator("mark")).toHaveText("<img src=x onerror");
    await expect(viewer.locator('img[src="x"]')).toHaveCount(0);
    expect(dialogs).toBe(0);
  });

  test("says why there is nothing to search", async ({ page }, testInfo) => {
    const scanned = { ...report, id: "text-scanned", pages: [[], []] };
    const { viewer } = await openDocumentPreview(page, testInfo, scanned);
    await viewer.getByRole("button", { name: FIND }).click();
    await expect(viewer.getByText(/não tem texto para pesquisar/)).toBeVisible();
    await expect(viewer.getByText("Nenhum resultado")).toHaveCount(0);

    // Closing returns the focus to where the search was opened from.
    await viewer.getByRole("button", { name: "Fechar pesquisa" }).click();
    await expect(viewer.getByRole("button", { name: FIND })).toBeFocused();
  });

  test("a preview without a text layer never asks for one", async ({ page }, testInfo) => {
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/document-preview/text")) asked.push(request.url());
    });
    const { viewer } = await openDocumentPreview(page, testInfo, {
      ...report,
      id: "text-legacy",
      text: null,
    });
    await find(page, "contrato");
    await expect(viewer.getByText(/não está disponível nesta visualização/)).toBeVisible();
    expect(asked).toEqual([]);
  });

  test("a failed load is retried and says how much of the document it covers", async ({
    page,
  }, testInfo) => {
    let status = 503;
    const { viewer } = await openDocumentPreview(page, testInfo, {
      ...report,
      id: "text-retry",
      sourcePages: 52,
      textStatus: () => status,
    });
    await find(page, "clausula");
    await expect(viewer.getByText("Não foi possível carregar o texto do documento.")).toBeVisible();
    status = 200;
    await viewer.getByRole("button", { name: "Tentar novamente" }).click();
    await expect(viewer.getByRole("search").getByText("1 de 1")).toBeVisible();
    await expect(viewer.getByText("A pesquisa cobre as 12 primeiras páginas de 52.")).toBeVisible();
  });

  for (const width of [320, 390]) {
    test(`fits a ${width}px phone without covering the first result`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 640 });
      const { viewer } = await openDocumentPreview(page, testInfo, {
        ...report,
        id: `text-phone-${width}`,
        sourcePages: 52,
      });
      await viewer.getByRole("button", { name: FIND }).click();
      const bar = viewer.getByRole("search", { name: FIND });
      await bar.getByRole("textbox").fill("contrato");
      await expect(bar.getByText("1 de 2")).toBeVisible();

      const barBox = (await bar.boundingBox())!;
      const rail = viewer.getByRole("toolbar", { name: "Controles do documento" });
      for (const box of [barBox, (await rail.boundingBox())!]) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
      for (const button of await rail.getByRole("button").all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      const mark = viewer.locator('[data-pdf-page="1"] mark');
      await expect
        .poll(async () => (await mark.boundingBox())!.y)
        .toBeGreaterThan(barBox.y + barBox.height);
    });
  }
});
