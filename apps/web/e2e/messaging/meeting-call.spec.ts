/**
 * Meeting call journeys (issue #1060).
 *
 * Entrar asks the server to admit this reader into the meeting's call, over the
 * same socket and with the same call.start every resource call uses; the
 * meeting read says when the reader's window opens and closes. As in the other
 * call suites (call-floating-handoff.spec.ts), there is no LiveKit here: these
 * journeys stop at the admission — what the client asks, when it may ask, and
 * what it says when the server refuses.
 */
import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

import {
  createScenario,
  installMessagingMocks,
  makeMessage,
  OTHER_USER_ID,
} from "../helpers/messagingApi";

const conversationId = "10600000-0000-4000-8000-000000000001";
const meetingId = "10600000-0000-4000-8000-000000000002";
const NOW = Date.parse("2026-11-03T12:40:00Z");
const OPENS = "2026-11-03T12:45:00Z";

function meeting(overrides: Record<string, unknown> = {}) {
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
    participant_count: 2,
    capabilities: ["meeting:join", "meeting:rsvp"],
    viewer_rsvp: "accepted",
    join_opens_at: OPENS,
    join_closes_at: "2026-11-03T14:30:00Z",
    ...overrides,
  };
}

async function openConversation(
  page: Page,
  fields: Record<string, unknown> = {},
  path = `/chat/channel/${conversationId}`,
) {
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
  await page.route(`**/api/chat/meetings/${meetingId}`, (route) =>
    route.fulfill({ json: { data: meeting(fields) } }),
  );
  await page.route(`**/api/chat/meetings/${meetingId}/participants?**`, (route) =>
    route.fulfill({ json: { data: { items: [] } } }),
  );
  await page.clock.install({ time: NOW });
  await page.goto(path);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
}

type Frame = Record<string, unknown>;

async function meetingCallStarts(page: Page): Promise<Frame[]> {
  const frames = await page.evaluate(() =>
    (window as unknown as { __e2eWebSocketMessages: () => Frame[] }).__e2eWebSocketMessages(),
  );
  return frames.filter((frame) => frame["type"] === "call.start");
}

async function refuse(page: Page, requestId: unknown, code: string) {
  await page.evaluate(
    ({ requestId, code }) =>
      (
        window as unknown as { __e2eEmitWebSocketEvent: (event: Frame) => void }
      ).__e2eEmitWebSocketEvent({
        type: "call.error",
        operation: "call.start",
        code,
        response_to: requestId,
      }),
    { requestId, code },
  );
}

const card = (page: Page) => page.getByTestId("meeting-card");
const enter = (page: Page) =>
  card(page).getByRole("button", { name: "Entrar na reunião Planejamento" });

test.describe("meeting call", () => {
  test.use({ timezoneId: "America/Sao_Paulo" });

  test("Entrar appears when the reader's window opens and asks for the meeting's call", async ({
    page,
  }) => {
    await openConversation(page);
    await expect(card(page)).toContainText("Planejamento");
    await expect(enter(page)).toHaveCount(0);

    // The card's one timer wakes at the window's edge; nothing polls.
    await page.clock.runFor(5 * 60_000);
    await expect(enter(page)).toBeVisible();
    await enter(page).click();

    await expect.poll(() => meetingCallStarts(page)).toHaveLength(1);
    const [start] = await meetingCallStarts(page);
    expect(start).toMatchObject({
      type: "call.start",
      target_type: "meeting",
      target_id: meetingId,
    });
    expect(Object.keys(start).sort()).toEqual([
      "call_type",
      "request_id",
      "target_id",
      "target_type",
      "type",
    ]);
    // Nothing secret reaches the address bar.
    expect(page.url()).toBe(`http://localhost:5173/chat/channel/${conversationId}`);

    await refuse(page, start["request_id"], "call_not_open");
    await expect(
      page.getByRole("alert").filter({ hasText: "A reunião ainda não está aberta para entrar." }),
    ).toBeVisible();
  });

  test("the details offer the same Entrar, and a refusal says only what the server allows", async ({
    page,
  }) => {
    await openConversation(page, { join_opens_at: "2026-11-03T12:00:00Z" });
    await card(page)
      .getByRole("button", { name: /^Detalhes da reunião/ })
      .click();
    const details = page.getByTestId("meeting-details");
    await details.getByRole("button", { name: "Entrar" }).click();

    await expect.poll(() => meetingCallStarts(page)).toHaveLength(1);
    const [start] = await meetingCallStarts(page);
    expect(start).toMatchObject({ target_type: "meeting", target_id: meetingId });
    await refuse(page, start["request_id"], "call_not_found");
    await expect(
      page.getByRole("alert").filter({ hasText: "Não foi possível entrar na chamada." }),
    ).toBeVisible();
  });

  test("/meet/<id> is a stable address that opens the meeting in its conversation", async ({
    page,
  }) => {
    await openConversation(page, {}, `/meet/${meetingId}`);
    await expect(page).toHaveURL(
      new RegExp(`/chat/channel/${conversationId}\\?meeting=${meetingId}$`),
    );
    await expect(
      page.getByTestId("meeting-details").getByRole("heading", { name: "Planejamento" }),
    ).toBeVisible();
  });

  test("a reader the server tells no window is never offered Entrar", async ({ page }) => {
    await openConversation(page, { join_opens_at: undefined, join_closes_at: undefined });
    await expect(card(page)).toContainText("Planejamento");
    await page.clock.runFor(30 * 60_000);
    await expect(enter(page)).toHaveCount(0);
    await card(page)
      .getByRole("button", { name: /^Detalhes da reunião/ })
      .click();
    await expect(
      page.getByTestId("meeting-details").getByRole("button", { name: "Entrar" }),
    ).toHaveCount(0);
    expect(await meetingCallStarts(page)).toHaveLength(0);
  });
  test("the meeting's dedicated tab rejoins the meeting's room under its title", async ({
    page,
  }) => {
    const callId = randomUUID();
    const call = {
      call_id: callId,
      request_id: randomUUID(),
      caller_id: OTHER_USER_ID,
      callee_id: "",
      call_type: "audio",
      status: "active",
      version: 1,
      created_at: "2026-11-03T12:45:00.000Z",
      occurred_at: "2026-11-03T12:45:00.000Z",
      expires_at: "2026-11-03T14:30:00.000Z",
      accepted_at: "2026-11-03T12:45:00.000Z",
      target_type: "meeting",
      target_id: meetingId,
    };
    const scenario = createScenario({
      kind: "channel",
      targetId: conversationId,
      targetName: "Equipe",
      messages: [],
    });
    await installMessagingMocks(page, scenario, { knownCalls: [{ callId, event: { call } }] });
    await page.route(`**/api/chat/meetings/${meetingId}`, (route) =>
      route.fulfill({ json: { data: meeting() } }),
    );
    // No LiveKit here (see the file header): the admission is where this stops.
    await page.route("**/api/media/media/livekit/token", () => undefined);

    await page.goto(`/call/${callId}`);

    await expect(page.getByRole("main", { name: "Chamada Planejamento" })).toBeVisible();
    const joins = async () =>
      (
        await page.evaluate(() =>
          (window as unknown as { __e2eWebSocketMessages: () => Frame[] }).__e2eWebSocketMessages(),
        )
      ).filter((frame) => frame["type"] === "call.join");
    await expect.poll(joins).toHaveLength(1);
    expect((await joins())[0]).toMatchObject({
      call_id: callId,
      target_type: "meeting",
      target_id: meetingId,
    });
  });
});
