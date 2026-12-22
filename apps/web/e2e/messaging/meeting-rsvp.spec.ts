/**
 * Meeting RSVP journeys (issue #1059).
 *
 * The server here is a small model of the RSVP contract: each participant's
 * answer, a PUT that records the caller's own, and a read whose summary and
 * `viewer_rsvp` are computed from those answers. Two pages of one context are
 * two clients of the same reader; a meeting.updated hint is how the server
 * tells the other one.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  createScenario,
  CURRENT_USER_ID,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
} from "../helpers/messagingApi";

const conversationId = "10590000-0000-4000-8000-000000000001";
const meetingId = "10590000-0000-4000-8000-000000000002";

type Answer = "pending" | "accepted" | "tentative" | "declined";

interface RSVPServer {
  answers: Record<string, Answer>;
  puts: unknown[];
  /** Status the next PUT answers with instead of recording it. */
  refuse?: number;
}

function newServer(): RSVPServer {
  return {
    answers: { [OTHER_USER_ID]: "accepted", [CURRENT_USER_ID]: "pending", "e2e-bruno": "pending" },
    puts: [],
  };
}

function read(server: RSVPServer) {
  const summary = { accepted: 0, tentative: 0, declined: 0, pending: 0 };
  for (const answer of Object.values(server.answers)) summary[answer] += 1;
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
    join_policy: "invited_only",
    status: "scheduled",
    version: 1,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    participant_count: Object.keys(server.answers).length,
    rsvp_summary: summary,
    organizer_name: "Ana Souza",
    capabilities: ["meeting:join", "meeting:rsvp"],
    viewer_rsvp: server.answers[CURRENT_USER_ID],
  };
}

async function installRSVPServer(page: Page, server: RSVPServer) {
  await page.route(`**/api/chat/meetings/${meetingId}`, (route) =>
    route.fulfill({ json: { data: read(server) } }),
  );
  await page.route(`**/api/chat/meetings/${meetingId}/rsvp`, async (route) => {
    expect(route.request().method()).toBe("PUT");
    const body = route.request().postDataJSON() as { rsvp: Answer };
    server.puts.push(body);
    if (server.refuse) {
      return route.fulfill({
        status: server.refuse,
        json: { error: { code: "conflict", message: "x" } },
      });
    }
    server.answers[CURRENT_USER_ID] = body.rsvp;
    return route.fulfill({
      json: {
        data: {
          meeting_id: meetingId,
          user_id: CURRENT_USER_ID,
          role: "attendee",
          rsvp: body.rsvp,
        },
      },
    });
  });
  await page.route(`**/api/chat/meetings/${meetingId}/participants?**`, (route) =>
    route.fulfill({ json: { data: { items: [] } } }),
  );
}

const card = (page: Page) => page.getByTestId("meeting-card");
const question = (page: Page) => card(page).getByRole("group", { name: "Você vai participar?" });

async function waitForSubscription(page: Page) {
  await page.waitForFunction(
    (target) =>
      (
        window as unknown as {
          __e2eHasSubscription?: (kind: string, targetId: string) => boolean;
        }
      ).__e2eHasSubscription?.("channel", target) === true,
    conversationId,
  );
}

async function openConversation(page: Page, server: RSVPServer) {
  const scenario = createScenario({
    kind: "channel",
    targetId: conversationId,
    targetName: "Equipe",
    messages: [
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
  await installRSVPServer(page, server);
  await page.clock.install({ time: new Date("2026-11-01T12:00:00Z") });
  await page.goto(`/chat/channel/${conversationId}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  await expect(question(page)).toBeVisible();
}

async function hintMeetingUpdated(page: Page) {
  await waitForSubscription(page);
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

test.describe("meeting RSVP", () => {
  test.use({ timezoneId: "America/Sao_Paulo" });

  test("answers from the card, once per answer, and the summary follows", async ({ page }) => {
    const server = newServer();
    await openConversation(page, server);
    await expect(card(page)).toContainText("1 confirmado · 2 pendentes");
    await expect(question(page).getByRole("button", { pressed: true })).toHaveCount(0);

    await question(page).getByRole("button", { name: "Vou", exact: true }).click();
    await expect(question(page).getByRole("button", { name: "Vou", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(card(page)).toContainText("2 confirmados · 1 pendente");
    // The same answer again sends nothing.
    await question(page).getByRole("button", { name: "Vou", exact: true }).click();
    await question(page).getByRole("button", { name: "Não vou" }).click();
    await expect(card(page)).toContainText("1 confirmado · 1 não vai · 1 pendente");
    expect(server.puts).toEqual([{ rsvp: "accepted" }, { rsvp: "declined" }]);
  });

  test("a second client converges on a hint, and a duplicate hint changes nothing", async ({
    context,
  }) => {
    const server = newServer();
    const [first, second] = await openTwo(context, server);

    await question(first).getByRole("button", { name: "Talvez" }).click();
    await expect(card(first)).toContainText("1 confirmado · 1 talvez · 1 pendente");
    await expect(question(second).getByRole("button", { pressed: true })).toHaveCount(0);

    await hintMeetingUpdated(second);
    await hintMeetingUpdated(second);
    await expect(question(second).getByRole("button", { name: "Talvez" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(card(second)).toContainText("1 confirmado · 1 talvez · 1 pendente");
    await expect(card(second)).toHaveCount(1);
    expect(server.puts).toHaveLength(1);
  });

  test("answers by keyboard from the details and keeps focus on the answer", async ({ page }) => {
    const server = newServer();
    await openConversation(page, server);
    await card(page)
      .getByRole("button", { name: /^Detalhes da reunião/ })
      .click();
    const details = page.getByTestId("meeting-details");
    const maybe = details.getByRole("button", { name: "Talvez" });
    await maybe.focus();
    await page.keyboard.press("Space");
    await expect(maybe).toHaveAttribute("aria-pressed", "true");
    await expect(maybe).toBeFocused();
    await expect(details).toContainText("1 confirmado · 1 talvez · 1 pendente");
    await page.keyboard.press("Escape");
    await expect(question(page).getByRole("button", { name: "Talvez" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(server.puts).toEqual([{ rsvp: "tentative" }]);
  });

  test("says why an answer was refused and keeps the stored one", async ({ page }) => {
    const server = newServer();
    server.answers[CURRENT_USER_ID] = "accepted";
    server.refuse = 409;
    await openConversation(page, server);
    await question(page).getByRole("button", { name: "Não vou" }).click();
    await expect(question(page).getByRole("alert")).toContainText("encerrada ou cancelada");
    await expect(question(page).getByRole("button", { name: "Vou", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});

async function openTwo(context: BrowserContext, server: RSVPServer): Promise<[Page, Page]> {
  const first = await context.newPage();
  const second = await context.newPage();
  await openConversation(first, server);
  await openConversation(second, server);
  await waitForSubscription(first);
  await waitForSubscription(second);
  return [first, second];
}
