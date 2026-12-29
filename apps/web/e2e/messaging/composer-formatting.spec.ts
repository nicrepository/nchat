import type { Editor } from "@tiptap/core";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import {
  createScenario,
  fillComposer,
  installMessagingMocks,
  messageBubble,
  messagesFor,
  type MessagingScenario,
  revealActions,
} from "../helpers/messagingApi";
import { openFormatting, redesign } from "../helpers/look";

async function openComposer(page: Page, target: "dm" | "channel" | "group" = "dm") {
  const kind = target === "channel" ? "channel" : "dm";
  const targetId = "composer-" + target;
  const scenario = createScenario({
    kind,
    targetId,
    targetName: "Equipe",
    messages: [],
    conversationType: target === "group" ? "group" : "direct",
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/${kind}/${targetId}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return scenario;
}

async function reloadConversation(page: Page, scenario: MessagingScenario) {
  const collection = scenario.kind === "channel" ? "channels" : "dm";
  const path = `/api/chat/${collection}/${scenario.targetId}/messages`;
  const loaded = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === path,
  );
  await page.reload();
  expect((await loaded).status()).toBe(200);
}

async function capture(element: Locator, info: TestInfo, name: string) {
  return element.screenshot({ path: info.outputPath(name + ".png"), animations: "disabled" });
}

const sentence = "Opa, esse é um teste de mensagem em italico";

// The native DOM selection can move before ProseMirror processes it. Read
// the live selection from TipTap's editor element solely to synchronize the
// next key. All mutations come from browser input and toolbar clicks.
async function waitForSelection(input: Locator, expected: { selection: string } | { end: string }) {
  await expect
    .poll(() =>
      input.evaluate((element, target) => {
        const { state } = (element as HTMLElement & { editor: Editor }).editor;
        const { from, to, empty, $from } = state.selection;
        if ("selection" in target) return state.doc.textBetween(from, to) === target.selection;
        return (
          empty &&
          $from.parent.textContent.endsWith(target.end) &&
          $from.parentOffset === $from.parent.content.size
        );
      }, expected),
    )
    .toBe(true);
}

async function selectLastWord(page: Page) {
  await fillComposer(page, sentence);
  const input = page.getByTestId("chat-composer-input");
  await waitForSelection(input, { end: sentence });
  for (let n = 1; n <= "italico".length; n++) {
    await page.keyboard.press("Shift+ArrowLeft");
    await waitForSelection(input, { selection: sentence.slice(-n) });
  }
  await expect(input).toBeFocused();
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
  [640, 360],
]) {
  test(`aparência e seleção a ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await openComposer(page);
    const box = page.getByTestId("chat-composer-box");
    await capture(box, info, "rest");
    await selectLastWord(page);
    await capture(box, info, "selected");
    const italic = (await openFormatting(page)).getByTestId("fmt-italic");
    await italic.hover();
    await capture(box, info, "hover");
    await italic.click();
    await expect(box.locator("em")).toHaveText("italico");
    await page.keyboard.press("ArrowRight");
    await page.mouse.move(0, 0);
    await capture(box, info, "italic");
  });
}

async function expectItalic(container: Locator, info: TestInfo, name: string) {
  const word = container.locator("em");
  await expect(word).toHaveText("italico");
  const loaded = await word.evaluate(async () => {
    await document.fonts.ready;
    return Array.from(document.fonts).some(
      (face) =>
        face.family.includes("Inter") && face.style === "italic" && face.status === "loaded",
    );
  });
  expect(loaded).toBe(true);
  // Compare actual painted glyphs with the same word forced upright.
  const painted = await capture(word, info, name);
  const upright = await word.screenshot({ style: "em { font-style: normal !important; }" });
  expect(painted.equals(upright)).toBe(false);
}

test("itálico visível no editor, na mensagem, resposta e edição", async ({ page }, info) => {
  const scenario = await openComposer(page);
  await selectLastWord(page);
  await page.getByTestId("fmt-italic").click();
  const editor = page.getByTestId("chat-composer-input");
  await expect(editor).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expectItalic(editor, info, "composer");
  await page.keyboard.press("Enter");
  await expect(editor).toHaveText("");
  expect(scenario.requests.dmPosts).toHaveLength(1);
  const [sent] = messagesFor(scenario);
  expect(sent.body_format).toBe("v2");
  expect(sent.body_text).toBe(sentence.replace("italico", "*italico*"));
  const bubble = messageBubble(page, sent.id);
  await expectItalic(bubble, info, "timeline");
  await reloadConversation(page, scenario);
  await revealActions(page, sent.id);
  await bubble.getByRole("button", { name: "Responder" }).click();
  await expectItalic(page.getByTestId("chat-composer-quote"), info, "quote");
  await page.getByRole("button", { name: "Cancelar resposta" }).click();
  await revealActions(page, sent.id);
  await bubble.getByRole("button", { name: "Editar mensagem" }).click();
  await expectItalic(page.getByTestId(`chat-edit-input-${sent.id}`), info, "edit");
});

test("dicas por teclado e mouse sem deslocamento ou corte", async ({ page }, info) => {
  // On a phone the redesign spells the tools out in a sheet; the row is a tablet's.
  await page.setViewportSize({ width: redesign ? 1024 : 390, height: 844 });
  await openComposer(page);
  await fillComposer(page, "teste");
  const box = page.getByTestId("chat-composer-box");
  const buttons = box.getByRole("button");
  const tooltip = page.getByRole("tooltip");
  const bounds = await box.boundingBox();
  const names = await buttons.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label")),
  );
  expect(names).toEqual(
    expect.arrayContaining([
      "Negrito",
      "Itálico",
      "Código",
      "Bloco de código",
      "Lista ordenada",
      "Lista não ordenada",
      "Anexar arquivo",
      "Inserir emoji",
      "Enviar mensagem",
    ]),
  );
  for (const button of await buttons.all()) {
    const label = await button.getAttribute("aria-label");
    expect(label).toBeTruthy();
    await button.hover();
    await expect(tooltip).toContainText(label!);
    await expect(tooltip).toBeInViewport({ ratio: 1 });
    expect(await button.getAttribute("aria-describedby")).toEqual(await tooltip.getAttribute("id"));
    expect(await box.boundingBox()).toEqual(bounds);
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
  }
  await page.mouse.move(0, 0);
  await page.getByTestId("chat-composer-input").focus();
  for (const button of await buttons.all()) {
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await expect(tooltip).toContainText((await button.getAttribute("aria-label"))!);
  }
  await expect(tooltip).toContainText("Enter");
  await page.screenshot({ path: info.outputPath("tooltip.png") });
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
  await page.getByTestId("toolbar-emoji-btn").click();
  await expect(page.getByTestId("toolbar-emoji-picker")).toBeVisible();
  await expect(tooltip).toHaveCount(0);
});

for (const target of ["dm", "channel", "group"] as const) {
  test(`listas mistas e quebra suave em ${target} sobrevivem ao envio, reload e edição`, async ({
    page,
  }, info) => {
    const scenario = await openComposer(page, target);
    const input = page.getByTestId("chat-composer-input");
    await page.getByTestId("fmt-ol").click();
    await expect(input).toBeFocused();
    await page.keyboard.insertText("Primeiro");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Segundo");
    await page.keyboard.press("Tab");
    await expect(input.locator("ol ol")).toHaveText("Segundo");
    await page.keyboard.press("Shift+Tab");
    await expect(input.locator("ol > li")).toHaveCount(2);
    await page.keyboard.press("Tab");
    await page.getByTestId("fmt-ul").click();
    await expect(input.locator("ol ul")).toHaveText("Segundo");
    await expect(input).toBeFocused();
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.insertText("continuação");
    await expect(input.locator("ol")).toHaveCSS("list-style-type", "decimal");
    await expect(input.locator("ul")).toHaveCSS("list-style-type", "disc");
    await capture(input, info, "list");
    await page.getByTestId("chat-send-btn").hover();
    await expect(page.getByRole("tooltip")).toHaveText("Enviar mensagem");
    expect(messagesFor(scenario)).toHaveLength(0);
    await page.getByTestId("chat-send-btn").click();
    await expect(input).toHaveText("");
    expect(messagesFor(scenario)).toHaveLength(1);
    const [sent] = messagesFor(scenario);
    expect(sent.body_format).toBe(target === "dm" ? "v2" : "v3");
    expect(sent.body_text).toContain("1. Primeiro\n  - Segundo");
    await reloadConversation(page, scenario);
    const bubble = messageBubble(page, sent.id);
    await expect(bubble.locator("ol ul li")).toHaveText("Segundocontinuação");
    await expect(bubble.locator("ol ul li br")).toHaveCount(1);
    await expect(bubble.locator("ol ul li")).toHaveCSS("display", "list-item");
    await capture(bubble.locator("ol"), info, "stored-list");
    await revealActions(page, sent.id);
    await bubble.getByRole("button", { name: "Editar mensagem" }).click();
    const edit = page.getByTestId(`chat-edit-input-${sent.id}`);
    await expect(edit.locator("ol ul li br")).toHaveCount(1);
    await expect(edit).toBeEditable();
    // Click the continuation line itself. A list item can extend far past
    // the text, and its centre is on the boundary between the two lines.
    const paragraph = edit.locator("ul li p");
    const position = await paragraph.evaluate((element) => ({
      x: element.clientWidth - 6,
      y: element.clientHeight - 6,
    }));
    await paragraph.click({ position });
    await expect(edit).toBeFocused();
    await expect(messageBubble(page, sent.id).getByTestId("fmt-ul")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.keyboard.press("End");
    await waitForSelection(edit, { end: "continuação" });
    await page.keyboard.press("Enter");
    await expect(edit.locator("ul li")).toHaveCount(2);
    expect(scenario.requests.patches).toHaveLength(0);
    await page.keyboard.insertText("Terceiro");
    await bubble.getByRole("button", { name: "Salvar" }).click();
    await expect(edit).toHaveCount(0);
    expect(scenario.requests.patches).toHaveLength(1);
    expect(scenario.requests.patches[0]).toMatchObject({
      body: sent.body_text + "\n  - Terceiro",
      body_format: sent.body_format,
    });
    await reloadConversation(page, scenario);
    await expect(bubble.locator("ol ul li")).toHaveText(["Segundocontinuação", "Terceiro"]);
    await expect(bubble.locator("ol ul li br")).toHaveCount(1);
  });
}

test("atalhos, desfazer, refazer e Enter em código", async ({ page }) => {
  const scenario = await openComposer(page);
  await selectLastWord(page);
  const input = page.getByTestId("chat-composer-input");
  const italic = page.getByTestId("fmt-italic");
  await page.keyboard.press("ControlOrMeta+i");
  await expect(input.locator("em")).toHaveText("italico");
  await expect(italic).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(italic).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("ControlOrMeta+y");
  await expect(input.locator("em")).toHaveText("italico");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Home");
  await expect.poll(() => page.evaluate(() => window.getSelection()?.anchorOffset)).toBe(0);
  await expect(italic).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("fmt-codeblock").click();
  await expect(input).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("<b>*literal*</b>");
  await expect(input.locator("pre")).toHaveText("\n<b>*literal*</b>" + sentence);
  await expect(italic).toBeDisabled();
  expect(messagesFor(scenario)).toHaveLength(0);
});

test("seleção por mouse e texto grande em tela estreita", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openComposer(page);
  await page.addStyleTag({
    content: ".chat-msg-area__composer-input {font-size: 22px !important}",
  });
  const box = page.getByTestId("chat-composer-box");
  const input = page.getByTestId("chat-composer-input");
  await fillComposer(page, "selecionar");
  const range = await input.evaluate((element) => {
    const text = document.createRange();
    text.selectNodeContents(element.querySelector("p")!);
    const rect = text.getClientRects()[0];
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await page.mouse.dblclick(range.x, range.y);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString().trim()))
    .toBe("selecionar");
  await capture(box, info, "large-selected");
  await (await openFormatting(page)).getByTestId("fmt-bold").click();
  await expect(input.locator("strong")).toHaveText("selecionar");
  await expect(input).toBeFocused();
  await (await openFormatting(page)).getByTestId("fmt-ol").click();
  await expect(input.locator("ol li strong")).toHaveText("selecionar");
  await expect(input).toBeFocused();
  await input.locator("ol li strong").click();
  await page.keyboard.press("End");
  await waitForSelection(input, { end: "selecionar" });
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("mensagem".repeat(12));
  await expect(input.locator("ol li")).toHaveCount(2);
  expect(await input.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await capture(box, info, "large-list");
});
