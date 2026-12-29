/**
 * Meeting details journeys (issue #1058).
 *
 * The card's Detalhes opens the details; the server is a small in-test model of
 * the Meeting API — reads, PATCH and cancel against If-Match, the roster — so
 * each journey sees what the real contract would answer, including a version
 * someone else moved on.
 */
import { expect, test, type Page, type Request } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
} from "../helpers/messagingApi";
import { meetingTitle } from "../helpers/look";

const conversationId = "10580000-0000-4000-8000-000000000001";
const meetingId = "10580000-0000-4000-8000-000000000002";
const detailsPath = `/chat/channel/${conversationId}`;

const ORGANIZER = [
  "meeting:update",
  "meeting:change_join_policy",
  "meeting:cancel",
  "meeting:manage_participants",
  "meeting:join",
];

type MeetingFields = Record<string, unknown>;

function meeting(overrides: MeetingFields = {}): MeetingFields {
  return {
    id: meetingId,
    workspace_id: "e2e-workspace",
    organizer_user_id: OTHER_USER_ID,
    conversation: { kind: "channel", id: conversationId },
    title: "Planejamento",
    description: "Pauta da semana",
    starts_at: "2026-11-03T13:00:00Z",
    ends_at: "2026-11-03T14:00:00Z",
    timezone: "America/Sao_Paulo",
    join_policy: "invited_only",
    status: "scheduled",
    version: 1,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    participant_count: 2,
    rsvp_summary: { accepted: 1, tentative: 0, declined: 0, pending: 1 },
    organizer_name: "Ana Souza",
    capabilities: ORGANIZER,
    ...overrides,
  };
}

interface Write {
  ifMatch: string | null;
  body: unknown;
}

interface MeetingServer {
  meeting: MeetingFields;
  patches: Write[];
  cancels: Write[];
  /** Before the next PATCH applies, someone else changes these fields. */
  concurrentEdit?: MeetingFields;
}

function written(request: Request): Write {
  return { ifMatch: request.headers()["if-match"] ?? null, body: request.postDataJSON() };
}

function bump(server: MeetingServer, fields: MeetingFields) {
  server.meeting = { ...server.meeting, ...fields, version: Number(server.meeting.version) + 1 };
}

const stale = { status: 412, json: { error: { code: "stale_version", message: "stale" } } };

async function installMeetingServer(page: Page, server: MeetingServer) {
  await page.route(`**/api/chat/meetings/${meetingId}`, async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { data: server.meeting } });
    expect(request.method()).toBe("PATCH");
    server.patches.push(written(request));
    if (server.concurrentEdit) {
      bump(server, server.concurrentEdit);
      server.concurrentEdit = undefined;
    }
    if (written(request).ifMatch !== `"${server.meeting.version}"`) return route.fulfill(stale);
    bump(server, written(request).body as MeetingFields);
    return route.fulfill({ json: { data: server.meeting } });
  });
  await page.route(`**/api/chat/meetings/${meetingId}/cancel`, async (route) => {
    server.cancels.push(written(route.request()));
    bump(server, { status: "cancelled", capabilities: [] });
    return route.fulfill({ json: { data: server.meeting } });
  });
  await page.route(`**/api/chat/meetings/${meetingId}/participants?**`, (route) =>
    route.fulfill({
      json: {
        data: {
          items: [
            {
              user_id: OTHER_USER_ID,
              role: "organizer",
              rsvp: "accepted",
              display_name: "Ana Souza",
            },
            { user_id: "e2e-bruno", role: "attendee", rsvp: "pending", display_name: "Bruno Lima" },
          ],
        },
      },
    }),
  );
}

async function openConversation(page: Page, fields: MeetingFields = {}, path = detailsPath) {
  const server: MeetingServer = { meeting: meeting(fields), patches: [], cancels: [] };
  const scenario = createScenario({
    kind: "channel",
    targetId: conversationId,
    targetName: "Equipe",
    messages: [
      makeMessage({ id: "before", body_text: "Vamos marcar?" }),
      makeMessage({
        id: "anchor",
        kind: "system",
        sender_id: OTHER_USER_ID,
        sender_display_name: "Ana",
        body_text: "",
        event_type: "meeting_scheduled",
        event_payload: { meeting_id: meetingId },
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await installMeetingServer(page, server);
  await page.clock.install({ time: new Date("2026-11-01T12:00:00Z") });
  await page.goto(path);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  return server;
}

const details = (page: Page) => page.getByTestId("meeting-details");
const card = (page: Page) => page.getByTestId("meeting-card");

async function openDetails(page: Page) {
  await card(page)
    .getByRole("button", { name: /^Detalhes da reunião/ })
    .click();
  await expect(details(page)).toBeVisible();
}

test.describe("meeting details", () => {
  test.use({ timezoneId: "America/Sao_Paulo" });

  test("edits from the card, against the version on screen, and the card follows", async ({
    page,
  }) => {
    const server = await openConversation(page);
    await openDetails(page);
    await expect(page).toHaveURL(new RegExp(`\\?meeting=${meetingId}$`));
    await expect(details(page)).toContainText("Ana Souza");
    await expect(details(page)).toContainText("1 confirmado · 1 pendente");
    await expect(details(page).getByRole("list")).toContainText("Bruno Lima");

    await details(page).getByRole("button", { name: "Editar" }).click();
    const title = details(page).getByLabel(meetingTitle);
    await expect(title).toBeFocused();
    await title.fill("Planejamento Q4");
    // A double click sends one request.
    await details(page).getByRole("button", { name: "Salvar alterações" }).dblclick();
    await expect(details(page).getByText("Alterações salvas.")).toBeVisible();
    expect(server.patches).toEqual([{ ifMatch: '"1"', body: { title: "Planejamento Q4" } }]);
    await expect(details(page).getByRole("heading", { name: "Planejamento Q4" })).toBeVisible();
    await expect(page.getByRole("article", { name: "Planejamento Q4" })).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(details(page)).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`${detailsPath}$`));
    await expect(card(page).getByRole("button", { name: /^Detalhes da reunião/ })).toBeFocused();
  });

  test("a conflict keeps the form and applies only the reader's change over the new version", async ({
    page,
  }) => {
    const server = await openConversation(page);
    server.concurrentEdit = { description: "Pauta revisada por outra pessoa" };
    await openDetails(page);
    await details(page).getByRole("button", { name: "Editar" }).click();
    await details(page).getByLabel(meetingTitle).fill("Planejamento Q4");
    await details(page).getByRole("button", { name: "Salvar alterações" }).click();

    await expect(details(page).getByRole("alert")).toContainText("Outra pessoa alterou");
    await expect(details(page).getByLabel(meetingTitle)).toHaveValue("Planejamento Q4");
    await details(page).getByRole("button", { name: "Salvar mesmo assim" }).click();
    await expect(details(page).getByText("Alterações salvas.")).toBeVisible();
    expect(server.patches.map((write) => write.ifMatch)).toEqual(['"1"', '"2"']);
    expect(server.patches[1].body).toEqual({ title: "Planejamento Q4" });
    await expect(details(page)).toContainText("Pauta revisada por outra pessoa");
  });

  test("cancels only after an explicit confirmation, and the meeting stays in history", async ({
    page,
  }) => {
    const server = await openConversation(page);
    await openDetails(page);
    await details(page).getByRole("button", { name: "Cancelar reunião" }).click();
    const question = details(page).getByRole("alertdialog");
    await expect(question).toBeFocused();
    await question.getByRole("button", { name: "Manter reunião" }).click();
    expect(server.cancels).toHaveLength(0);

    await details(page).getByRole("button", { name: "Cancelar reunião" }).click();
    await question.getByRole("button", { name: "Cancelar reunião" }).click();
    await expect(details(page).getByText(/Reunião cancelada/)).toBeVisible();
    expect(server.cancels).toEqual([{ ifMatch: '"1"', body: {} }]);
    await expect(details(page).locator('[data-phase="cancelled"]')).toHaveText(/Cancelada/);
    await expect(details(page).getByRole("button", { name: "Editar" })).toHaveCount(0);
    await expect(card(page).getByText("Cancelada")).toBeVisible();
    await expect(card(page)).toHaveCount(1);
  });

  test("opens from its link, survives a refresh, and offers a reader only reading", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openConversation(
      page,
      { capabilities: ["meeting:join"] },
      `${detailsPath}?meeting=${meetingId}`,
    );
    await expect(details(page)).toBeVisible();
    await expect(details(page).getByRole("button", { name: "Editar" })).toHaveCount(0);
    await expect(details(page).getByRole("button", { name: "Cancelar reunião" })).toHaveCount(0);

    await page.reload();
    await expect(details(page).getByRole("heading", { name: "Planejamento" })).toBeVisible();

    await details(page).getByRole("button", { name: "Copiar link" }).click();
    await expect(details(page).getByText("Link copiado.")).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(new URL(copied).pathname + new URL(copied).search).toBe(
      `${detailsPath}?meeting=${meetingId}`,
    );
  });

  test("a link to something that is not a meeting opens nothing", async ({ page }) => {
    await openConversation(page, {}, `${detailsPath}?meeting=nao-e-uma-reuniao`);
    await expect(card(page)).toBeVisible();
    await expect(details(page)).toHaveCount(0);
  });
});

test.describe("meeting details on a phone", () => {
  test.use({ timezoneId: "America/Sao_Paulo", viewport: { width: 375, height: 667 } });

  test("is a bottom sheet whose actions stay reachable by keyboard", async ({ page }) => {
    await openConversation(page, {}, `${detailsPath}?meeting=${meetingId}`);
    const sheet = details(page);
    await expect(sheet).toBeVisible();
    const box = await sheet.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(Math.round(box!.x + box!.width)).toBeLessThanOrEqual(375);
    expect(Math.round(box!.y + box!.height)).toBe(667);
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    const cancel = sheet.getByRole("button", { name: "Cancelar reunião" });
    await cancel.scrollIntoViewIfNeeded();
    await expect(cancel).toBeInViewport();
    // Tab stays inside the sheet.
    await sheet.getByRole("button", { name: "Fechar detalhes da reunião" }).focus();
    await page.keyboard.press("Shift+Tab");
    expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  });
});
