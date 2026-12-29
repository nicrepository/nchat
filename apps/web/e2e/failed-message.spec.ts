import { expect, test, type Page, type Route } from "@playwright/test";

import {
  OTHER_USER_ID,
  createScenario,
  fillComposer,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "./helpers/messagingApi";

/** A message that did not go out, with the redesign on (issue #1397). */

async function openChannel(page: Page, targetId: string) {
  const first = makeMessage({
    id: `${targetId}-m0`,
    sender_id: OTHER_USER_ID,
    body_text: "bom dia",
  });
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Redesenho",
    messages: [first],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(messageBubble(page, first.id)).toBeVisible();
  return scenario;
}

/** Answers the first send with `answer`, and lets the others through. */
async function failFirst(page: Page, targetId: string, answer: (route: Route) => Promise<void>) {
  const keys: (string | undefined)[] = [];
  await page.route(`**/api/chat/channels/${targetId}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 1) return answer(route);
    return route.fallback();
  });
  return keys;
}

const composer = (page: Page) => page.getByTestId("chat-composer-input");
const failed = (page: Page) => page.getByTestId("failed-message");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function send(page: Page, text: string) {
  await fillComposer(page, text);
  await button(page, "Enviar mensagem").click();
}

test("a dropped connection leaves the message in the conversation, and trying again sends it once", async ({
  page,
}, testInfo) => {
  const channel = uniqueId(testInfo, "failed");
  const scenario = await openChannel(page, channel);
  const keys = await failFirst(page, channel, (route) => route.abort("connectionfailed"));

  await send(page, "chega em dez minutos");
  await expect(failed(page)).toContainText("chega em dez minutos");
  await expect(failed(page).getByRole("alert")).toContainText("Sem conexão com o servidor.");
  await expect(composer(page)).toHaveText("");

  await button(page, "Tentar novamente").click();
  await expect(failed(page)).toHaveCount(0);
  await expect(page.getByRole("log").getByText("chega em dez minutos")).toHaveCount(1);
  expect(scenario.requests.channelPosts).toHaveLength(1);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("a refused message says why, and only offers to edit or delete it", async ({
  page,
}, testInfo) => {
  const channel = uniqueId(testInfo, "refused");
  await openChannel(page, channel);
  await failFirst(page, channel, (route) =>
    route.fulfill({ status: 422, json: { error: { code: "malicious_url", message: "blocked" } } }),
  );

  await send(page, "veja https://exemplo.test");
  await expect(failed(page)).toContainText("Este link foi bloqueado por segurança.");
  await expect(button(page, "Tentar novamente")).toHaveCount(0);

  await button(page, "Editar").focus();
  await page.keyboard.press("Enter");
  await expect(failed(page)).toHaveCount(0);
  await expect(composer(page)).toHaveText("veja https://exemplo.test");
});
