import { expect, test, type Page } from "@playwright/test";

import { redesign } from "../helpers/look";
import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  OTHER_CHANNEL_NAME,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  channelDetailsFixture,
  createScenario,
  emitConversationEvent,
  emitPresence,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "../helpers/messagingApi";

/** People and availability in the header (issue #1394); the current look has neither. */

const online = [
  { user_id: CURRENT_USER_ID, display_name: CURRENT_USER_NAME, role: "moderator" as const },
  { user_id: OTHER_USER_ID, display_name: OTHER_USER_NAME, role: "member" as const },
].map((member) => ({ ...member, presence: "online" as const }));

function countDetails(page: Page) {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (/\/(channels|dm)\/[^/]+\/details$/.test(request.url())) asked.push(request.url());
  });
  return asked;
}

async function openChannel(page: Page, targetId: string, detailsFail = false) {
  const message = makeMessage({ id: `${targetId}-m1`, body_text: "Mensagem no canal" });
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Tamanho E2E",
    messages: [message],
  });
  for (const channel of scenario.sidebarChannels) {
    scenario.channelDetails.set(channel.id, channelDetailsFixture(channel, online, 12));
  }
  await installMessagingMocks(page, scenario);
  if (detailsFail) {
    await page.route("**/channels/*/details", (route) => route.fulfill({ status: 503 }));
  }
  await page.goto(`/chat/channel/${targetId}`);
  await expect(messageBubble(page, message.id)).toBeVisible();
  return scenario;
}

test.describe("tamanho da conversa no cabeçalho", () => {
  test.skip(!redesign, "o visual atual não mostra a segunda linha");

  test("mostra pessoas e disponíveis, acompanha a presença e a entrada de gente", async ({
    page,
  }, testInfo) => {
    const targetId = uniqueId(testInfo, "size");
    const asked = countDetails(page);
    const scenario = await openChannel(page, targetId);
    const header = page.getByTestId("chat-msg-header");
    await expect(header.getByText("12 membros, 2 disponíveis")).toBeVisible();

    await emitPresence(page, {
      kind: "channel",
      targetId,
      user: { user_id: OTHER_USER_ID, state: "offline", updated_at: "2026-06-01T00:00:00.000Z" },
    });
    await expect(header.getByText("12 membros, 1 disponível")).toBeVisible();
    expect(asked).toHaveLength(1);

    scenario.channelDetails.get(targetId)!.member_count = 13;
    await emitConversationEvent(page, scenario, {
      kind: "channel",
      targetId,
      message: makeMessage({ id: `${targetId}-event`, body_text: "entrou" }),
    });
    await expect(header.getByText("13 membros, 1 disponível")).toBeVisible();
  });

  test("pergunta uma vez por conversa ao ir e voltar", async ({ page }, testInfo) => {
    const asked = countDetails(page);
    await openChannel(page, uniqueId(testInfo, "size-nav"));
    const header = page.getByTestId("chat-msg-header");
    await expect(header.getByText(/^12 membros/)).toBeVisible();
    await page.getByRole("option", { name: OTHER_CHANNEL_NAME }).click();
    await expect(header.getByText(OTHER_CHANNEL_NAME)).toBeVisible();
    await expect(header.getByText(/^12 membros/)).toBeVisible();
    await page.goBack();
    await expect(header.getByText("Tamanho E2E")).toBeVisible();
    await expect(header.getByText(/^12 membros/)).toBeVisible();
    expect(asked).toHaveLength(2);
  });

  test("sem a contagem, continua dizendo o tipo", async ({ page }, testInfo) => {
    const answered = page.waitForResponse(/\/channels\/[^/]+\/details$/);
    await openChannel(page, uniqueId(testInfo, "size-fail"), true);
    expect((await answered).status()).toBe(503);
    await expect(page.getByTestId("chat-msg-header").getByText("Canal público")).toBeVisible();
  });
});
