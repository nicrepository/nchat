import { expect, test, type Locator } from "@playwright/test";

import { columnLetters, openSheetPreview, type PreviewWorkbook } from "../helpers/documentPreview";

const people = ["Ana Souza", "Bruno Lima", "Carla Dias", "João Pereira"];
const sales = [
  ["Data", "Cliente", "Quantidade", "Total", "Margem", "Observação"],
  ...Array.from({ length: 400 }, (_, index) => [
    `${String((index % 28) + 1).padStart(2, "0")}/01/2027`,
    people[index % people.length],
    String(index + 1),
    "R$ 1.234,50",
    "12,5%",
    index % 9 === 0 ? "Entregar na filial do centro e avisar por telefone antes de sair" : "",
  ]),
];
const workbook: PreviewWorkbook = {
  id: "book",
  filename: "vendas.xlsx",
  sheets: [
    { name: "Resumo", rows: sales },
    { name: "Janeiro", rows: [["Produto"], ["João-de-barro de cerâmica"]] },
    { name: "Fevereiro", rows: [] },
  ],
};

const cellBar = (viewer: Locator) => viewer.getByRole("group", { name: "Célula selecionada" });

/** The active cell is in sight, and not under the letters or the numbers. */
async function expectActiveCellInSight(viewer: Locator) {
  const grid = viewer.getByRole("grid");
  await expect
    .poll(() =>
      grid.evaluate((element) => {
        const cell = document.getElementById(element.getAttribute("aria-activedescendant") ?? "");
        if (!cell) return "fora da tela";
        const { left, top, right, bottom } = cell.getBoundingClientRect();
        const corners = [
          [left + 3, top + 3],
          [right - 3, bottom - 3],
        ];
        const seen = corners.every(([x, y]) => cell.contains(document.elementFromPoint(x, y)));
        return seen ? "visível" : "coberta";
      }),
    )
    .toBe("visível");
}

test.describe("Spreadsheet read as a grid (#1211)", () => {
  test("keeps the letters, the numbers and the headings in sight", async ({ page }, testInfo) => {
    const { viewer, requests } = await openSheetPreview(page, testInfo, workbook);
    const grid = viewer.getByRole("grid", { name: "Resumo" });
    const letter = grid.getByRole("columnheader", { name: "B", exact: true });
    const heading = grid.getByRole("gridcell", { name: "Cliente" });
    const before = [await letter.boundingBox(), await heading.boundingBox()];

    await grid.hover();
    await page.mouse.wheel(0, 4000);
    await expect(grid.getByRole("rowheader", { name: "150", exact: true })).toBeVisible();
    expect([await letter.boundingBox(), await heading.boundingBox()]).toEqual(before);
    expect(requests.original).toBe(0);
  });

  test("draws only what is on screen of the largest sheet", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const rows = Array.from({ length: 5000 }, (_, row) =>
      Array.from({ length: 100 }, (_, column) => `${columnLetters(column)}${row + 1}`),
    );
    const { viewer } = await openSheetPreview(page, testInfo, {
      id: "largest",
      filename: "maior.csv",
      sheets: [{ name: "", rows, truncatedRows: true, truncatedColumns: true }],
    });
    const grid = viewer.getByRole("grid");
    const drawn = () => grid.getByRole("gridcell").count();
    expect(await drawn()).toBeLessThan(1200);
    await expect(
      viewer.getByText(/as 5\.000 primeiras linhas e as 100 primeiras colunas/),
    ).toBeVisible();

    await grid.focus();
    await page.keyboard.press("ControlOrMeta+End");
    await expect(cellBar(viewer)).toContainText("CV5000");
    await expectActiveCellInSight(viewer);
    expect(await drawn()).toBeLessThan(1200);

    // Dragging the scroll bar across the whole sheet never leaves it blank.
    for (const share of [0.75, 0.5, 0.25, 0]) {
      const row = await grid.evaluate((element, part) => {
        element.scrollTop = (element.scrollHeight - element.clientHeight) * part;
        return Math.ceil(element.scrollTop / 28) + 4;
      }, share);
      await expect(grid.getByRole("rowheader", { name: String(row), exact: true })).toBeVisible();
    }
    expect(await drawn()).toBeLessThan(1200);
  });

  test("walks through the cells with the keyboard", async ({ page, context }, testInfo) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { viewer } = await openSheetPreview(page, testInfo, workbook);
    const grid = viewer.getByRole("grid");
    await grid.focus();

    for (const key of ["PageDown", "PageDown", "ArrowDown", "End", "PageUp", "ArrowUp", "Home"]) {
      await page.keyboard.press(key);
      await expectActiveCellInSight(viewer);
    }
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await expect(cellBar(viewer)).toContainText("F2Entregar na filial do centro e avisar");
    await page.keyboard.press("ControlOrMeta+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sales[1][5]);
  });

  test("opens each tab where it was left, and asks for it once", async ({ page }, testInfo) => {
    const { viewer, loaded } = await openSheetPreview(page, testInfo, workbook);
    const grid = viewer.getByRole("grid", { name: "Resumo" });
    await grid.getByRole("gridcell", { name: "Bruno Lima" }).first().click();
    await grid.evaluate((element) => (element.scrollTop = 5000));
    await expect(grid.getByRole("rowheader", { name: "190", exact: true })).toBeVisible();
    expect(new Set(loaded)).toEqual(new Set([1]));
    loaded.length = 0;

    await viewer.getByRole("tab", { name: "Janeiro" }).click();
    await expect(viewer.getByRole("gridcell", { name: "Produto" })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(viewer.getByRole("tab", { name: "Fevereiro" })).toBeFocused();
    await expect(viewer.getByText("Esta aba está vazia.")).toBeVisible();

    await viewer.getByRole("tab", { name: "Resumo" }).click();
    await expect.poll(() => grid.evaluate((element) => element.scrollTop)).toBe(5000);
    await expect(cellBar(viewer)).toContainText("B3Bruno Lima");
    expect(new Set(loaded)).toEqual(new Set([2, 3]));
  });

  test("searches the whole workbook", async ({ page }, testInfo) => {
    const { viewer } = await openSheetPreview(page, testInfo, workbook);
    await page.keyboard.press("ControlOrMeta+f");
    const field = page.getByRole("textbox", { name: "Pesquisar no documento" });
    await field.fill("joao");
    await expect(viewer.getByText("1 de 101")).toBeVisible();
    await expectActiveCellInSight(viewer);

    // Backwards from the first one: the last is on the next tab.
    await field.press("Shift+Enter");
    await expect(viewer.getByRole("tab", { name: "Janeiro" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(viewer.getByRole("gridcell", { name: /^João-de-barro/ })).toBeVisible();
    await expect(viewer.locator("mark").first()).toHaveText("João");

    await field.press("Shift+Enter");
    await expect(viewer.getByRole("tab", { name: "Resumo" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expectActiveCellInSight(viewer);
    await page.keyboard.press("Escape");
    await expect(viewer.getByRole("search")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
  });

  test("a formula, a link and markup are only text", async ({ page }, testInfo) => {
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    const hostile = [
      "<img src=x onerror=alert(1)>",
      "=HYPERLINK(A1)",
      "javascript:alert(1)",
      "<script>alert(1)</script>",
    ];
    const { viewer } = await openSheetPreview(page, testInfo, {
      id: "hostile",
      filename: "hostil.xlsx",
      sheets: [
        { name: "<b>Aba</b>", rows: [hostile] },
        { name: "<svg onload=alert(1)>", rows: [] },
      ],
    });
    for (const text of hostile) {
      await viewer.getByRole("gridcell", { name: text }).click();
      await expect(cellBar(viewer)).toContainText(text);
    }
    await expect(viewer.getByRole("tab", { name: "<svg onload=alert(1)>" })).toBeVisible();
    await expect(viewer.getByRole("grid").locator("a, img, script, svg")).toHaveCount(0);
    expect(dialogs).toBe(0);
  });

  test("a tab that does not load can be tried again", async ({ page }, testInfo) => {
    let status = 503;
    const { viewer } = await openSheetPreview(page, testInfo, {
      ...workbook,
      id: "flaky",
      sheetStatus: (sheet) => (sheet === 2 ? status : 200),
    });
    await viewer.getByRole("tab", { name: "Janeiro" }).click();
    await expect(viewer.getByRole("alert")).toContainText("Não foi possível carregar");
    await expect(viewer.getByRole("grid")).toHaveCount(0);

    status = 200;
    await viewer.getByRole("button", { name: "Tentar novamente" }).click();
    await expect(viewer.getByRole("gridcell", { name: "Produto" })).toBeVisible();
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
    { width: 844, height: 390 },
  ]) {
    test(`fits ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      const { viewer } = await openSheetPreview(page, testInfo, {
        ...workbook,
        id: `fit-${viewport.width}`,
        sourceSheets: 40,
        sheets: [
          ...workbook.sheets,
          ...Array.from({ length: 12 }, (_, index) => ({ name: `Filial ${index + 1}`, rows: [] })),
        ],
      });
      const grid = viewer.getByRole("grid");
      await expect(viewer.getByText(/tem as 15 primeiras abas de 40/)).toBeVisible();

      // Zoom keeps the reader on the same rows.
      await grid.evaluate((element) => (element.scrollTop = 2800));
      await expect(grid.getByRole("rowheader", { name: "103", exact: true })).toBeVisible();
      await viewer.getByRole("button", { name: "Aumentar zoom" }).click();
      await expect.poll(() => grid.evaluate((element) => element.scrollTop)).toBe(3500);
      await expect(grid.getByRole("rowheader", { name: "103", exact: true })).toBeVisible();

      // The last tab comes into view, and nothing leaves the screen sideways.
      await viewer.getByRole("tab", { name: "Resumo" }).focus();
      await page.keyboard.press("End");
      await expect(viewer.getByRole("tab", { name: "Filial 12" })).toBeInViewport({ ratio: 0.95 });
      await page.keyboard.press("Home");
      await page.keyboard.press("ControlOrMeta+f");
      for (const control of [
        page.getByRole("textbox", { name: "Pesquisar no documento" }),
        viewer.getByRole("button", { name: "Fechar pesquisa" }),
        viewer.getByRole("button", { name: "Aumentar zoom" }),
        viewer.getByRole("button", { name: "Fechar visualização" }),
      ]) {
        await expect(control).toBeInViewport({ ratio: 1 });
      }
      await expect(grid).toBeVisible();
      expect((await grid.boundingBox())!.height).toBeGreaterThan(130);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
