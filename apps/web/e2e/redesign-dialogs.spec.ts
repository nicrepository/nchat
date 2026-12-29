import { expect, test, type Page } from "@playwright/test";

import {
  OTHER_USER_ID,
  OTHER_USER_NAME,
  SECOND_CANDIDATE_ID,
  SECOND_CANDIDATE_NAME,
  createScenario,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * The forms and dialogs with the redesign on (issue #1386). What each one does
 * has its own suite with the current look; this one holds what only a browser
 * can tell: that a common meeting needs no scrolling, that a phone keeps the
 * actions in sight, and how a dialog is left.
 */

const people = [
  { user_id: "11111111-1111-4111-8111-000000000001", display_name: "Ana Prado" },
  { user_id: "11111111-1111-4111-8111-000000000002", display_name: "Bia Nunes" },
];

async function openChannel(page: Page, targetId: string) {
  const message = makeMessage({
    id: `${targetId}-m1`,
    sender_id: OTHER_USER_ID,
    body_text: "olá",
    created_at: "2026-01-05T09:00:00.000Z",
  });
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Redesenho",
    messages: [message],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/chat/meeting-candidates/**", (route) =>
    route.fulfill({ json: { data: { items: people } } }),
  );
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(messageBubble(page, message.id)).toBeVisible();
}

const scheduling = (page: Page) => page.getByRole("dialog", { name: "Agendar reunião" });
const openScheduling = async (page: Page) => {
  await page.getByRole("button", { name: "Agendar reunião" }).click();
  await expect(scheduling(page).getByRole("checkbox", { name: "Ana Prado" })).toBeVisible();
};

test("schedules a common meeting without the calendar and without scrolling", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openChannel(page, uniqueId(testInfo, "meeting"));
  let sent: Record<string, unknown> | undefined;
  await page.route("**/api/chat/meetings", (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({
      status: 201,
      json: { data: { ...sent, id: "meeting-1", status: "scheduled", version: 1 } },
    });
  });
  await openScheduling(page);
  const dialog = scheduling(page);
  expect(await dialog.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);

  await dialog.getByRole("button", { name: "Amanhã" }).click();
  await dialog.getByLabel("Hora").fill("10:00");
  await dialog.getByRole("radio", { name: "45 min" }).check();
  await expect(dialog.getByText(/, 10:00 às 10:45$/)).toBeVisible();
  await dialog.getByRole("checkbox", { name: "Bia Nunes" }).check();
  await dialog.getByRole("button", { name: "Agendar reunião" }).click();

  await expect(dialog.getByText(/Reunião criada com sucesso/)).toBeVisible();
  expect(sent).toMatchObject({
    participants: [{ user_id: people[1].user_id, role: "attendee" }],
    join_policy: "invited_only",
  });
  expect(Date.parse(String(sent!.ends_at)) - Date.parse(String(sent!.starts_at))).toBe(45 * 60_000);
});

test("on a phone the meeting fills the screen and its actions stay in sight", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChannel(page, uniqueId(testInfo, "phone"));
  await openScheduling(page);
  const dialog = scheduling(page);
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(360);
  const submit = dialog.getByRole("button", { name: "Agendar reunião" });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "Adicionar descrição" }).click();
  await expect(submit).toBeInViewport({ ratio: 1 });
  expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
});

test("a new conversation keeps the focus inside, and Escape and the outside close it", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openChannel(page, uniqueId(testInfo, "leave"));
  const dialog = page.getByRole("dialog", { name: "Nova conversa" });
  const opener = page.getByRole("button", { name: "Nova conversa" });

  await opener.click();
  await expect(dialog.getByRole("searchbox", { name: "Pesquisar pessoa" })).toBeFocused();
  for (let step = 0; step < 6; step++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await opener.click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(dialog).toHaveCount(0);
});

test("a private channel is created with the keyboard alone, and only by its button", async ({
  page,
}, testInfo) => {
  const targetId = uniqueId(testInfo, "dm");
  const scenario = createScenario({
    kind: "dm",
    targetId,
    targetName: OTHER_USER_NAME,
    messages: [makeMessage({ id: `${targetId}-m1`, body_text: "olá" })],
    dmCandidates: [{ userId: SECOND_CANDIDATE_ID, displayName: SECOND_CANDIDATE_NAME }],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/dm/${targetId}?visual=novo`);
  await page.getByRole("button", { name: "Nova conversa" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Nova conversa" });
  await expect(dialog).toBeVisible();

  await dialog.getByRole("radio", { name: "Pessoas" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "Canal" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByLabel("Nome do canal")).toBeFocused();
  await page.keyboard.type("Projeto Sigiloso");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Alterar endereço do canal" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("radio", { name: "Público" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "Privado" })).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("searchbox", { name: "Pesquisar pessoa" })).toBeFocused();
  await page.keyboard.type(SECOND_CANDIDATE_NAME);
  await page.keyboard.press("Enter");
  const found = dialog
    .getByRole("list", { name: "Pessoas encontradas" })
    .getByRole("button", { name: SECOND_CANDIDATE_NAME });
  await expect(found).toBeVisible();
  await found.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("list", { name: "Membros selecionados" })).toContainText(
    SECOND_CANDIDATE_NAME,
  );
  expect(scenario.requests.channelCreates).toHaveLength(0);

  await dialog.getByRole("button", { name: "Criar canal" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  expect(scenario.requests.channelCreates[0].body).toEqual({
    slug: "projeto-sigiloso",
    display_name: "Projeto Sigiloso",
    type: "private",
    initial_member_ids: [SECOND_CANDIDATE_ID],
  });
});

test("people and channel keep a draft each, and Escape creates nothing", async ({
  page,
}, testInfo) => {
  const targetId = uniqueId(testInfo, "drafts");
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Geral",
    messages: [makeMessage({ id: `${targetId}-m1`, body_text: "olá" })],
    dmCandidates: [
      { userId: SECOND_CANDIDATE_ID, displayName: SECOND_CANDIDATE_NAME },
      { userId: OTHER_USER_ID, displayName: OTHER_USER_NAME },
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  const opener = page.getByRole("button", { name: "Nova conversa" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Nova conversa" });
  const search = dialog.getByRole("searchbox", { name: "Pesquisar pessoa" });
  await expect(search).toBeFocused();
  for (const name of [SECOND_CANDIDATE_NAME, OTHER_USER_NAME]) {
    await search.fill(name);
    await dialog.getByRole("button", { name }).press("Enter");
  }
  await dialog.getByLabel("Nome do grupo (opcional)").fill("Infra 🚀");

  await dialog.getByRole("radio", { name: "Pessoas" }).focus();
  await page.keyboard.press("ArrowRight");
  await dialog.getByLabel("Nome do canal").fill("Operações");
  await dialog.getByRole("radio", { name: "Privado" }).check();

  await dialog.getByRole("radio", { name: "Canal" }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByLabel("Nome do grupo (opcional)")).toHaveValue("Infra 🚀");
  const chosen = dialog.getByRole("list", { name: "Pessoas selecionadas" });
  await expect(chosen).toContainText(SECOND_CANDIDATE_NAME);
  await expect(chosen).toContainText(OTHER_USER_NAME);

  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByLabel("Nome do canal")).toHaveValue("Operações");
  await expect(dialog.getByRole("radio", { name: "Privado" })).toBeChecked();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  expect(scenario.requests.groupCreates).toEqual([]);
  expect(scenario.requests.dmCreates).toEqual([]);
  expect(scenario.requests.channelCreates).toHaveLength(0);
});
