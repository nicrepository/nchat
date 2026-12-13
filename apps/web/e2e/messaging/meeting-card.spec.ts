/**
 * Meeting card journeys (issue #1057).
 *
 * The timeline row is the meeting_scheduled anchor the server persists; the
 * card's content is the authorized meeting read, mocked here per test so each
 * journey controls exactly what the server answers. Realtime hints go through
 * the shared mocked WebSocket, as the server's would.
 */
import { expect, test, type Page } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
} from "../helpers/messagingApi";

const conversationId = "10570000-0000-4000-8000-000000000001";
const meetingId = "10570000-0000-4000-8000-000000000002";

type MeetingFields = Record<string, unknown>;

function meeting(overrides: MeetingFields = {}): MeetingFields {
  return {
    id: meetingId,
    workspace_id: "e2e-workspace",
    organizer_user_id: OTHER_USER_ID,
    conversation: { kind: "channel", id: conversationId },
    title: "Planejamento",
    description: "",
    starts_at: "2026-11-03T13:00:00Z",
    ends_at: "2026-11-03T14:00:00Z",
    timezone: "America/Sao_Paulo",
    join_policy: "conversation_members",
    status: "scheduled",
    version: 1,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    participant_count: 3,
    ...overrides,
  };
}

interface MeetingServer {
  /** What the next reads answer: a status and, for 200, the meeting. */
  answer: { status: number; meeting?: MeetingFields };
  reads: number;
}

async function openConversation(page: Page, answer: MeetingServer["answer"]) {
  const server: MeetingServer = { answer, reads: 0 };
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
      makeMessage({ id: "after", body_text: "Combinado" }),
    ],
  });
  await installMessagingMocks(page, scenario);
  await page.route(`**/api/chat/meetings/${meetingId}`, async (route) => {
    expect(route.request().method()).toBe("GET");
    server.reads += 1;
    const { status, meeting: body } = server.answer;
    if (status === 200) {
      await route.fulfill({ json: { data: body } });
      return;
    }
    await route.fulfill({ status, json: { error: { code: "error", message: "private" } } });
  });
  await page.goto(`/chat/channel/${conversationId}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  return server;
}

async function hintMeetingUpdated(page: Page) {
  await page.waitForFunction(
    (target) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.("channel", target) === true,
    conversationId,
  );
  await page.evaluate(
    ({ target, id }) =>
      (
        window as unknown as { __e2eEmitWebSocketEvent: (event: Record<string, unknown>) => void }
      ).__e2eEmitWebSocketEvent({
        schema_version: 1,
        type: "meeting.updated",
        workspace_id: "e2e-workspace",
        target_type: "channel",
        target_id: target,
        meeting_id: id,
      }),
    { target: conversationId, id: meetingId },
  );
}

const card = (page: Page) => page.getByTestId("meeting-card");

test.describe("meeting card in the timeline", () => {
  test.use({ timezoneId: "America/Sao_Paulo" });

  test("shows the meeting and converges to an edit and a cancellation without F5", async ({
    page,
  }) => {
    await page.clock.install({ time: new Date("2026-11-01T12:00:00Z") });
    const server = await openConversation(page, { status: 200, meeting: meeting() });

    const article = page.getByRole("article", { name: "Planejamento" });
    await expect(article).toBeVisible();
    await expect(article).toContainText("Ana agendou uma reunião");
    await expect(article.getByText("Agendada")).toBeVisible();
    await expect(article.locator("time").first()).toHaveAttribute(
      "datetime",
      "2026-11-03T13:00:00Z",
    );
    await expect(article).toContainText("Fuso: America/Sao Paulo (GMT-3)");
    await expect(article).toContainText("3 participantes");

    server.answer = { status: 200, meeting: meeting({ title: "Planejamento Q4", version: 2 }) };
    await hintMeetingUpdated(page);
    await expect(page.getByRole("article", { name: "Planejamento Q4" })).toBeVisible();
    await expect(card(page)).toHaveCount(1);

    server.answer = {
      status: 200,
      meeting: meeting({ title: "Planejamento Q4", status: "cancelled", version: 3 }),
    };
    await hintMeetingUpdated(page);
    await expect(card(page).getByText("Cancelada")).toBeVisible();
    await expect(card(page)).toHaveCount(1);

    // Reload: the anchor is history and the card reads the meeting again.
    const readsBeforeReload = server.reads;
    await page.reload();
    await expect(card(page).getByText("Cancelada")).toBeVisible();
    await expect(card(page)).toHaveCount(1);
    expect(server.reads).toBeGreaterThan(readsBeforeReload);
  });

  test("says nothing about a meeting the reader may not see", async ({ page }) => {
    await openConversation(page, { status: 404 });
    const article = page.getByRole("article", { name: "Ana agendou uma reunião" });
    await expect(article).toContainText("Esta reunião não está disponível para você.");
    await expect(article).not.toContainText("Planejamento");
    await expect(article.locator("time")).toHaveCount(0);
  });

  test("recovers from a failed read on its own", async ({ page }) => {
    const server = await openConversation(page, { status: 503 });
    await expect(card(page)).toContainText("Não foi possível carregar a reunião.");
    server.answer = { status: 200, meeting: meeting() };
    await expect(page.getByRole("article", { name: "Planejamento" })).toBeVisible({
      timeout: 15_000,
    });
  });

  test("counts down to the start without polling the clock", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-11-03T12:44:30Z") });
    await openConversation(page, { status: 200, meeting: meeting() });
    await expect(card(page).getByText("Agendada")).toBeVisible();

    await page.clock.runFor(60_000);
    await expect(card(page).getByText("Começa em 15 min")).toBeVisible();
    await page.clock.runFor(14 * 60_000);
    await expect(card(page).getByText("Começa em 1 min")).toBeVisible();
    await page.clock.runFor(30_000);
    await expect(card(page).getByText("Em andamento")).toBeVisible();
  });

  test("fits a small phone without overflowing the timeline", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.clock.install({ time: new Date("2026-11-01T12:00:00Z") });
    await openConversation(page, {
      status: 200,
      meeting: meeting({ title: "Planejamento trimestral com todas as áreas envolvidas 🚀" }),
    });
    const box = await card(page).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(360);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
});

test.describe("meeting card for a reader in another zone", () => {
  test.use({ timezoneId: "Asia/Tokyo" });

  test("gives both the reader's time and the meeting's", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-11-01T12:00:00Z") });
    await openConversation(page, { status: 200, meeting: meeting() });
    const article = page.getByRole("article", { name: "Planejamento" });
    await expect(article).toContainText("ter., 3 de nov., 22:00");
    await expect(article).toContainText("(seu horário)");
    await expect(article).toContainText(
      "ter., 3 de nov., 10:00 – 11:00 no fuso da reunião, America/Sao Paulo (GMT-3)",
    );
  });
});
