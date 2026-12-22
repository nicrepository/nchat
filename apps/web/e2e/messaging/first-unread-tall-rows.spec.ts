import { expect, test } from "@playwright/test";

import {
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  installMessagingMocks,
  makeMessage,
} from "../helpers/messagingApi";

// Issue #1353: rows far taller than the virtualizer's estimate, measured right
// after the first-unread trip lands, used to drag the viewport back ~2000px —
// the virtualizer wrote its resize correction from an offset cached before the
// trip. The shape mirrors the conversation where it was reported: a 13-line
// message of very long lines, a few short ones, then a 219-line unread message.

const GROUP_ID = "e2e-tall-rows-group";

function tallText(lines: number, lineChars: number): string {
  return Array.from({ length: lines }, (_, i) =>
    `Linha ${i + 1}: ${"texto longo ".repeat(Math.ceil(lineChars / 12))}`.slice(0, lineChars),
  ).join("\n");
}

function conversation() {
  let at = Date.parse("2026-12-10T08:00:00Z");
  const next = () => new Date((at += 60_000)).toISOString();
  const short = (id: string) =>
    makeMessage({
      id,
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_text: `Mensagem ${id}`,
      created_at: next(),
    });
  return [
    ...Array.from({ length: 70 }, (_, i) => short(`early-${i}`)),
    makeMessage({
      id: "tall-read",
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_text: tallText(13, 550),
      created_at: next(),
    }),
    ...Array.from({ length: 6 }, (_, i) => short(`read-${i}`)),
    makeMessage({
      id: "tall-unread",
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_text: tallText(219, 57),
      created_at: next(),
    }),
    ...Array.from({ length: 6 }, (_, i) => short(`unread-${i}`)),
  ];
}

test("abre na primeira não lida mesmo com mensagens muito mais altas que a estimativa", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createScenario({
    kind: "dm",
    conversationType: "group",
    targetId: GROUP_ID,
    targetName: "Grupo com mensagens longas",
    messages: conversation(),
  });
  const group = scenario.sidebarDMs.find((dm) => dm.id === GROUP_ID);
  if (!group) throw new Error("group fixture missing");
  group.unread_count = 7;

  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/dm/${GROUP_ID}`);

  // Where the divider sits below the top of the scrollport. The navigator aims
  // it at the context margin (22% of the viewport); rows above the fold taking
  // their real height afterwards may still nudge it by a few dozen pixels,
  // which is the virtualizer's normal compensation. The regression put it
  // under the fold — out of the mounted window altogether — so the contract
  // is: on screen, in the top third, with some history visible above it.
  const dividerOffset = () =>
    page.evaluate(() => {
      const list = document.querySelector<HTMLElement>(".chat-msg-area__list");
      const divider = document.querySelector<HTMLElement>(".chat-msg-area__new-messages-divider");
      if (!list || !divider) return null;
      const offset = divider.getBoundingClientRect().top - list.getBoundingClientRect().top;
      return { offset: Math.round(offset), viewport: list.clientHeight };
    });
  const placedAtBoundary = async () => {
    const at = await dividerOffset();
    return at !== null && at.offset >= 40 && at.offset <= at.viewport / 3;
  };

  await expect.poll(placedAtBoundary, { timeout: 5_000 }).toBe(true);
  // Settled, not passing through: still there once every late measurement ran.
  await page.waitForTimeout(1_000);
  expect(await placedAtBoundary()).toBe(true);
});
