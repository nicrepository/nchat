import { expect, test, type Locator, type Page } from "@playwright/test";

import { openTextFile } from "../helpers/documentPreview";

const LIMIT = 2 * 1024 * 1024;
const LONG = "tempo esgotado depois de 30 s, nova tentativa em 5 s, ".repeat(6);
/** Larger than what the viewer reads, and with lines that need several rows. */
const bigLog = Array.from({ length: 30_000 }, (_, index) => {
  const order = `pedido=${String(index).padStart(5, "0")}`;
  return index % 50 === 49
    ? `${order} ERRO sem conexão com o banco: ${LONG}`
    : `${order} INFO atendido em 12 ms, resposta enviada para o cliente pela fila`;
}).join("\n");

const row = (text: Locator, line: number) => text.locator(`[data-line="${line}"]`);
const current = (text: Locator) => text.locator("mark[aria-current]");
const find = (page: Page) => page.getByRole("textbox", { name: "Pesquisar no documento" });

/** The line at the top of the text. */
const topLine = (text: Locator) =>
  text.evaluate((element) => {
    const { left, top } = element.getBoundingClientRect();
    const seen = document.elementFromPoint(left + 100, top + 12);
    return Number(seen?.closest<HTMLElement>("[data-line]")?.dataset.line);
  });

test.describe("Text and logs read as text (#1212)", () => {
  test("shows HTML and script as text, and runs nothing", async ({ page }, testInfo) => {
    const requested: string[] = [];
    page.on("request", (request) => requested.push(new URL(request.url()).pathname));
    const hostile = [
      `<script>window.ran = "script"</script>`,
      `<img src="/rastreio.png" onerror="window.ran = 'img'">`,
      `<svg onload="window.ran = 'svg'"><a href="javascript:window.ran = 'link'">clique</a></svg>`,
      `<iframe src="/rastreio.html"></iframe><style>body { display: none }</style>`,
      `{{constructor.constructor("window.ran = 'template'")()}} \${window.ran = 1}`,
    ];
    const { text } = await openTextFile(page, testInfo, {
      id: "hostile",
      filename: "pagina.txt",
      contentType: "text/html; charset=utf-8",
      content: hostile.join("\n"),
    });

    for (const [index, line] of hostile.entries()) {
      await expect(row(text, index + 1)).toHaveText(line);
    }
    // Marking a result splits the text, and what is split is still text.
    await page.keyboard.press("Control+f");
    await find(page).fill("window.ran");
    await expect(current(text)).toHaveText("window.ran");
    expect(await text.locator("script, img, svg, iframe, style, a").count()).toBe(0);
    expect(await page.evaluate(() => (window as { ran?: unknown }).ran)).toBeUndefined();
    expect(requested.filter((path) => path.startsWith("/rastreio"))).toEqual([]);
  });

  test("reads only the start of a large file, and all of it can be reached", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, text, ranges } = await openTextFile(page, testInfo, {
      id: "large",
      filename: "servidor.txt",
      content: bigLog,
    });
    await expect(row(text, 1)).toBeVisible();
    expect([...ranges]).toEqual([`bytes=0-${LIMIT - 1}`]);
    const notice = dialog.getByText(/Mostrando as [\d.]+ primeiras linhas/);
    await expect(notice).toBeVisible();
    const last = Number((await notice.innerText()).match(/[\d.]+/)![0].replaceAll(".", ""));

    await text.press("End");
    await expect(row(text, last)).toBeInViewport();
    await text.press("Home");
    await expect(row(text, 1)).toBeInViewport();
  });

  test("goes to each result, from the line being read on", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, text } = await openTextFile(page, testInfo, {
      id: "search",
      filename: "servidor.txt",
      content: bigLog,
    });
    await row(text, 5_000).evaluate((element) => element.scrollIntoView());
    await dialog.getByRole("button", { name: "Pesquisar no documento" }).click();
    await find(page).fill("CONEXAO");

    await expect(row(text, 5_000).locator("mark[aria-current]")).toHaveText("conexão");
    await expect(current(text)).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(row(text, 5_050).locator("mark[aria-current]")).toBeInViewport();

    // Far away, over blocks that were never drawn.
    await page.keyboard.press("Shift+Enter");
    await find(page).fill("pedido=00049");
    await expect(row(text, 50).locator("mark[aria-current]")).toBeInViewport();
    await find(page).fill("pedido=20049");
    await expect(row(text, 20_050).locator("mark[aria-current]")).toBeInViewport();
    await expect(dialog.locator(".document-find__count")).toContainText("1 de 1");

    await page.keyboard.press("Escape");
    await expect(find(page)).toHaveCount(0);
    await expect(text.locator("mark")).toHaveCount(0);
    await expect(dialog).toBeVisible();
  });

  test("wraps long lines or scrolls them under the numbers, in the same place", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    const { dialog, text } = await openTextFile(page, testInfo, {
      id: "wrap",
      filename: "servidor.txt",
      content: bigLog,
    });
    const overflow = () => text.evaluate((element) => element.scrollWidth - element.clientWidth);
    await row(text, 7_020).evaluate((element) => element.scrollIntoView());
    expect(await topLine(text)).toBe(7_020);
    expect(await overflow()).toBe(0);

    await dialog.getByRole("button", { name: "Quebrar linhas longas" }).click();
    await expect.poll(() => topLine(text)).toBe(7_020);
    expect(await overflow()).toBeGreaterThan(1_000);
    await text.evaluate((element) => element.scrollBy({ left: 900 }));
    const number = await row(text, 7_050).evaluate((element) => {
      const scroller = element.closest(".text-lines")!.getBoundingClientRect();
      const { top, height } = element.getBoundingClientRect();
      // The number is generated content of the line: it covers the text that goes under it.
      const seen = document.elementFromPoint(scroller.left + 4, top + height / 2);
      return seen === element;
    });
    expect(number).toBe(true);

    await dialog.getByRole("button", { name: "Aumentar zoom" }).click();
    await expect.poll(() => topLine(text)).toBe(7_020);
    await dialog.getByRole("button", { name: "Quebrar linhas longas" }).click();
    await expect.poll(() => topLine(text)).toBe(7_020);
    expect(await overflow()).toBe(0);
  });

  test("selects all of the file as it was written, without the numbers", async ({
    page,
  }, testInfo) => {
    const content = `${"primeira\n\n  recuada\t<b>\n".repeat(300)}última`;
    const { text } = await openTextFile(page, testInfo, {
      id: "copy",
      filename: "notas.txt",
      content,
    });
    await text.press("Control+a");
    const selected = await page.evaluate(() => window.getSelection()!.toString());
    expect(selected.trimEnd()).toBe(content);
  });

  test("shows a table that is not one as text", async ({ page }, testInfo) => {
    const { text } = await openTextFile(page, testInfo, {
      id: "csv",
      filename: "lista.csv",
      contentType: "text/csv",
      content: "Ana\nBruno\nCarla",
    });
    await expect(row(text, 3)).toHaveText("Carla");
  });

  test("tries again after a failure", async ({ page }, testInfo) => {
    const { dialog, text } = await openTextFile(page, testInfo, {
      id: "retry",
      filename: "notas.txt",
      content: "voltou",
      // Development mounts twice.
      refusals: 2,
    });
    await expect(dialog.getByRole("alert")).toContainText("Não foi possível carregar o arquivo.");
    await dialog.getByRole("button", { name: "Tentar novamente" }).click();
    await expect(row(text, 1)).toHaveText("voltou");
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
    { width: 844, height: 390 },
  ]) {
    test(`fits ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      const { dialog, text } = await openTextFile(page, testInfo, {
        id: "fit",
        filename: "servidor.txt",
        content: bigLog,
      });
      await expect(row(text, 1)).toBeVisible();
      await page.keyboard.press("Control+f");
      await find(page).fill("conexão");
      await expect(current(text)).toBeInViewport();

      const area = (await text.boundingBox())!;
      expect(area.width).toBe(viewport.width);
      expect(area.height).toBeGreaterThan(viewport.height * 0.45);
      for (const button of await dialog.locator(".document-reader__footer button").all()) {
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(36);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    });
  }
});
