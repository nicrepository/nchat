import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * The redesign on a phone (issue #1390): the bottom bar and what it says, the
 * way back to the list, and the sheet that holds the composer's other tools.
 */
test.use({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true });

async function open(page: Page, testInfo: TestInfo, path: (id: string) => string) {
  const targetId = uniqueId(testInfo, "celular");
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Redesenho",
    messages: [makeMessage({ sender_id: OTHER_USER_ID, body_text: "Bom dia" })],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`${path(targetId)}?visual=novo`);
  return { scenario, targetId };
}

const home = () => "/chat";
const channel = (id: string) => `/chat/channel/${id}`;
const row = (page: Page) => page.getByRole("option", { name: /Redesenho/ });
const bar = (page: Page) => page.getByRole("navigation", { name: "Seções", exact: true });
const tab = (page: Page, name: string | RegExp) => bar(page).getByRole("link", { name });
const more = (page: Page) => page.getByRole("button", { name: "Mais opções da mensagem" });
const sheet = (page: Page) => page.getByRole("dialog", { name: "Mais opções da mensagem" });

test("the bar leads to each section and says which one is open", async ({ page }, testInfo) => {
  await open(page, testInfo, home);
  await expect(tab(page, "Conversas")).toHaveAttribute("aria-current", "page");
  await expect(row(page)).toBeVisible();
  for (const [name, url] of [
    ["Favoritos", /\/chat\/favorites$/],
    [/^Avisos/, /\/notifications$/],
    ["Perfil", /\/profile$/],
    ["Conversas", /\/chat$/],
  ] as const) {
    await tab(page, name).tap();
    await expect(page).toHaveURL(url);
    await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
    await expect(bar(page).locator("[aria-current]")).toHaveCount(1);
  }
});

test("every target of the bar takes a finger", async ({ page }, testInfo) => {
  await open(page, testInfo, home);
  for (const link of await bar(page).getByRole("link").all()) {
    const box = (await link.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
});

test("the bar leaves the conversation to the conversation, and Back brings it", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, home);
  await row(page).tap();
  await expect(page.getByText("Bom dia")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Voltar" }).tap();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(row(page)).toBeVisible();
  await expect(tab(page, "Conversas")).toBeFocused();

  // The system's own Back returns to what was being read.
  await page.goBack();
  await expect(page.getByText("Bom dia")).toBeVisible();
});

test("the bar makes room for the keyboard", async ({ page }, testInfo) => {
  await open(page, testInfo, () => "/chat/search");
  const field = page.getByRole("searchbox");
  await field.tap();
  await expect(bar(page)).toBeHidden();
  await field.blur();
  await expect(bar(page)).toBeVisible();
});

test("a sheet closes with a tap outside, which presses nothing else", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, home);
  await page.getByRole("button", { name: "Mais opções para canal Redesenho" }).tap();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect([box.x, box.width, box.y + box.height]).toEqual([0, 360, 780]);
  const place = (await row(page).boundingBox())!;
  await page.touchscreen.tap(place.x + 20, place.y + place.height / 2);
  await expect(menu).toHaveCount(0);
  await expect(page).toHaveURL(/\/chat$/);
});

test("the message's sheet formats what is being written", async ({ page }, testInfo) => {
  const { scenario } = await open(page, testInfo, channel);
  await page.getByTestId("chat-composer-input").tap();
  await more(page).tap();
  await expect(sheet(page)).toBeVisible();
  await sheet(page)
    .getByRole("button", { name: /Negrito/ })
    .tap();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByTestId("chat-composer-input")).toBeFocused();
  await page.keyboard.type("importante");
  await expect(page.getByTestId("chat-composer-input").locator("strong")).toHaveText("importante");
  await page.getByRole("button", { name: "Enviar mensagem" }).tap();
  await expect.poll(() => scenario.requests.channelPosts.length).toBe(1);
});

test("the message's sheet hands over to what it opens, and gets the focus back", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, channel);
  await more(page).tap();
  await sheet(page)
    .getByRole("button", { name: /prioridade/i })
    .tap();
  await expect(sheet(page)).toBeHidden();
  const priority = page.getByRole("dialog", { name: /prioridade/i });
  await priority.getByRole("radio", { name: /Importante/ }).tap();
  await priority.getByRole("button", { name: "Aplicar" }).tap();
  await expect(page.getByTestId("composer-priority-summary")).toBeVisible();
  await expect(more(page)).toBeFocused();

  await more(page).tap();
  const chooser = page.waitForEvent("filechooser");
  await sheet(page).getByRole("button", { name: "Anexar arquivo" }).tap();
  expect((await chooser).isMultiple()).toBe(true);
  await expect(sheet(page)).toBeHidden();
});

test("the message's sheet closes with Escape and with a tap outside", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, channel);
  await more(page).tap();
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(more(page)).toBeFocused();
  await more(page).tap();
  await expect(sheet(page)).toBeVisible();
  await page.touchscreen.tap(180, 100);
  await expect(sheet(page)).toBeHidden();
});

test("one Escape closes one level, although Back hears that key too", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, channel);
  await page.getByRole("button", { name: "Detalhes do canal" }).tap();
  const details = page.getByTestId("chat-conversation-details");
  await expect(details).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(page).toHaveURL(/\/chat\/channel\//);
});

test("leaving a field does not move the page under the tap that left it", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, () => "/chat/search");
  await page.getByRole("searchbox").tap();
  await expect(bar(page)).toBeHidden();
  const main = page.getByRole("main", { name: "Área de mensagens" });
  const before = (await main.boundingBox())!.height;
  // What is on screen in the frame right after the field is left.
  const after = await page.evaluate(async () => {
    (document.activeElement as HTMLElement).blur();
    await new Promise(requestAnimationFrame);
    return document.querySelector("main")!.getBoundingClientRect().height;
  });
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
  await expect.poll(async () => (await main.boundingBox())!.height).toBeLessThan(before - 40);
});

test("Back goes to the list from the second conversation too, not to the first", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, home);
  const back = page.getByRole("button", { name: "Voltar" });
  await row(page).tap();
  await expect(page.getByText("Bom dia")).toBeVisible();
  await back.tap();
  await expect(page).toHaveURL(/\/chat$/);
  await page.getByRole("option", { name: new RegExp(OTHER_USER_NAME) }).tap();
  await expect(page).toHaveURL(/\/chat\/dm\//);
  await back.tap();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(row(page)).toBeVisible();
});

test("reloaded, the list opens over the conversation and gives it back", async ({
  page,
}, testInfo) => {
  await open(page, testInfo, channel);
  const back = page.getByRole("button", { name: "Voltar" });
  await expect(back).toBeVisible();
  await page.reload();
  await expect(row(page)).toBeVisible();
  // The conversation already open is picked: nothing changes in the address.
  await row(page).tap();
  await expect(row(page)).toBeHidden();
  await expect(page.getByText("Bom dia")).toBeVisible();

  await page.reload();
  await expect(tab(page, "Conversas")).toBeFocused();
  await expect(page.getByTestId("chat-header-back")).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(row(page)).toBeHidden();
  await expect(back).toBeFocused();
});

test("details opened from the list give the focus to the way back", async ({ page }, testInfo) => {
  await open(page, testInfo, channel);
  await expect(page.getByTestId("chat-header-back")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Mais opções para canal Redesenho" }).tap();
  await page.getByRole("menuitem", { name: "Detalhes do canal" }).tap();
  await expect(page.getByText("Bom dia")).toBeAttached();
  await page.getByRole("button", { name: "Fechar detalhes do canal" }).tap();
  await expect(page.getByTestId("chat-conversation-details")).toBeHidden();
  await expect(page.getByRole("button", { name: "Voltar" })).toBeFocused();
});
