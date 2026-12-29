import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  CURRENT_USER_ID,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  emitMessageCreated,
  emitPresence,
  groupDetailsFixture,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  revealActions,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * Sidebar, header and conversation with the redesign on (issue #1384). The
 * suites of each feature run with the current look; this one holds what the new
 * layout could break: where things are, and what the reader can still reach.
 */

const LONG = "Uma mensagem longa, que ocupa a linha inteira da conversa. ".repeat(12).trim();

async function openChannel(page: Page, targetId: string, count = 40) {
  const messages = Array.from({ length: count }, (_, index) =>
    makeMessage({
      id: `${targetId}-m${index}`,
      sender_id: index % 2 ? CURRENT_USER_ID : OTHER_USER_ID,
      sender_display_name: index % 2 ? "Autora" : OTHER_USER_NAME,
      body_text: index === count - 2 ? LONG : `mensagem ${index}`,
      created_at: new Date(Date.UTC(2026, 0, 5, 9, index * 6)).toISOString(),
    }),
  );
  const scenario = createScenario({ kind: "channel", targetId, targetName: "Redesenho", messages });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(messageBubble(page, messages.at(-1)!.id)).toBeVisible();
  return { scenario, messages };
}

const box = async (locator: Locator) => (await locator.boundingBox())!;
const timeline = (page: Page) => page.locator(".chat-msg-area__list");
const fromBottom = (page: Page) =>
  timeline(page).evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);

test("the reader's own messages are on the right, everyone else's on the left", async ({
  page,
}, testInfo) => {
  const { messages } = await openChannel(page, uniqueId(testInfo, "lines"));
  const theirs = messageBubble(page, messages.at(-2)!.id);
  const own = messageBubble(page, messages.at(-1)!.id);
  const body = ".chat-msg-area__msg-bubble";
  const [list, right, left] = [
    await box(timeline(page)),
    await box(own.locator(body)),
    await box(theirs.locator(body)),
  ];
  const middle = list.x + list.width / 2;
  expect(right.x).toBeGreaterThan(middle);
  expect(left.x).toBeLessThan(middle);
  await expect(theirs.getByTestId("chat-msg-sender")).toHaveText(OTHER_USER_NAME);
  await expect(own.getByTestId("chat-msg-sender")).toHaveCount(0);
  await expect(own.getByText("Você", { exact: true })).toBeAttached();
  await expect(page.getByText("Canal público")).toBeVisible();
  await expect(page.getByText("Workspace Nic-Labs")).toHaveCount(0);
});

test("every message offers its actions, a full line included", async ({ page }, testInfo) => {
  const { messages } = await openChannel(page, uniqueId(testInfo, "actions"));
  const list = await box(timeline(page));
  for (const message of messages.slice(-3)) {
    const bubble = await revealActions(page, message.id);
    const toolbar = bubble.getByRole("toolbar", { name: "Reagir à mensagem" });
    await expect(toolbar).toBeVisible();
    const bar = await box(toolbar);
    const row = await box(bubble);
    expect(bar.x).toBeGreaterThanOrEqual(list.x);
    expect(bar.x + bar.width).toBeLessThanOrEqual(list.x + list.width);
    // It touches its own row, so the pointer reaches it without leaving.
    expect(bar.y).toBeLessThan(row.y + row.height);
    expect(bar.y + bar.height).toBeGreaterThan(row.y);
    await bubble.getByRole("button", { name: "Responder" }).click();
    await page.keyboard.press("Escape");
  }
});

test("opens at the end, follows it, and goes back to it", async ({ page }, testInfo) => {
  const targetId = uniqueId(testInfo, "scroll");
  const { scenario, messages } = await openChannel(page, targetId);
  await expect.poll(() => fromBottom(page)).toBeLessThan(4);

  const arrived = makeMessage({
    id: `${targetId}-new`,
    sender_id: OTHER_USER_ID,
    sender_display_name: OTHER_USER_NAME,
    body_text: "acabou de chegar",
    created_at: new Date(Date.UTC(2026, 0, 5, 20)).toISOString(),
  });
  await emitMessageCreated(page, scenario, { kind: "channel", targetId, message: arrived });
  await expect(messageBubble(page, arrived.id)).toBeVisible();
  await expect.poll(() => fromBottom(page)).toBeLessThan(4);

  await timeline(page).evaluate((list) => list.scrollTo({ top: 0 }));
  await expect(messageBubble(page, messages[0].id)).toBeVisible();
  await page.locator(".chat-msg-area__scroll-bottom-btn").click();
  await expect.poll(() => fromBottom(page)).toBeLessThan(4);
});

const STATE_ON_SCREEN = {
  available: "online",
  busy: "busy",
  dnd: "dnd",
  brb: "brb",
  away: "away",
  offline: "offline",
};
const STATES = Object.keys(STATE_ON_SCREEN) as (keyof typeof STATE_ON_SCREEN)[];

test("the six states differ by drawing, not by colour alone", async ({ page }, testInfo) => {
  const targetId = uniqueId(testInfo, "presence");
  const scenario = createScenario({
    kind: "dm",
    targetId,
    targetName: "Equipe",
    conversationType: "group",
    messages: [],
  });
  scenario.groupDetails.set(
    targetId,
    groupDetailsFixture({ id: targetId, name: "Equipe" }, [
      { user_id: OTHER_USER_ID, display_name: OTHER_USER_NAME, presence: "online" },
    ]),
  );
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/dm/${targetId}?visual=novo`);
  await page.getByTestId("chat-details-toggle").click();

  const badge = page.locator(".chat-details .presence-dot");
  const drawings: string[] = [];
  for (const [minute, availability] of STATES.entries()) {
    await emitPresence(page, {
      kind: "dm",
      targetId,
      user: {
        user_id: OTHER_USER_ID,
        state: "online",
        availability,
        updated_at: new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString(),
      },
    });
    await expect(badge).toHaveAttribute("data-presence", STATE_ON_SCREEN[availability]);
    drawings.push(await badge.innerHTML());
  }
  expect(new Set(drawings).size).toBe(STATES.length);
});

test.describe("under a finger", () => {
  test.use({ viewport: { width: 320, height: 740 }, hasTouch: true, isMobile: true });

  test("lifting the finger of a long press chooses nothing in the menu it opened", async ({
    page,
  }, testInfo) => {
    const { messages } = await openChannel(page, uniqueId(testInfo, "press"));
    const reactions: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "GET" && request.url().includes("/reactions")) {
        reactions.push(request.url());
      }
    });
    const bubble = messageBubble(page, messages.at(-1)!.id).locator(".chat-msg-area__msg-bubble");
    const { x, y, height } = await box(bubble);
    const finger = await page.context().newCDPSession(page);
    const touchPoints = [{ x: x + 40, y: y + height / 2 }];
    await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
    const menu = page.getByRole("toolbar", { name: "Reagir à mensagem" });
    await expect(menu).toBeVisible();
    // The case under test: the menu is what is under the finger now.
    expect(
      await page.evaluate(
        ([at]) => Boolean(document.elementFromPoint(at.x, at.y)?.closest('[role="toolbar"]')),
        touchPoints,
      ),
    ).toBe(true);
    await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await menu.getByRole("button", { name: "Mais reações" }).tap();
    await expect(page.getByRole("dialog", { name: "Escolher reação" })).toBeVisible();
    expect(reactions).toEqual([]);
  });
});

for (const width of [360, 834, 1440]) {
  test(`nothing overflows at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await openChannel(page, uniqueId(testInfo, `w${width}`));
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const title = page.getByTestId("chat-msg-header").getByText("Redesenho");
    expect(await title.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      0,
    );
  });
}
