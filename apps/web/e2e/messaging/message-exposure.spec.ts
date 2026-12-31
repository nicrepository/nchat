import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  GROUP_DM_ID,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  dropWebSocket,
  installMessagingMocks,
  makeMessage,
  uniqueId,
  type MessagingScenario,
} from "../helpers/messagingApi";

/**
 * #1364 — what was individually shown, from the pixels to the request.
 *
 * The capability is off everywhere: these specs turn it on in the mocked server
 * alone, by giving the sidebar an access context. The mock keeps the endpoint's
 * contract; what the real one validates, authorizes and stores is proven against
 * PostgreSQL by chat-service's message_exposure_endpoint_postgres_test.go.
 */

const LIST = ".chat-msg-area__list";
/** The writer's window and some margin: whatever was due has been sent. */
const SETTLED = 3_500;

function conversation(testInfo: TestInfo, label: string, read: number, unread: number) {
  const targetId = uniqueId(testInfo, label);
  const row = (kind: string, i: number, minute: number) =>
    makeMessage({
      id: `${targetId}-${kind}-${i}`,
      sender_id: OTHER_USER_ID,
      sender_display_name: OTHER_USER_NAME,
      body_text: `Mensagem ${kind} ${i}`,
      created_at: new Date(Date.UTC(2026, 6, 15, 9, minute)).toISOString(),
    });
  const messages = [
    ...Array.from({ length: read }, (_, i) => row("lida", i, i)),
    ...Array.from({ length: unread }, (_, i) => row("nova", i, read + i)),
  ];
  const scenario = createScenario({ kind: "channel", targetId, targetName: "Exposição", messages });
  scenario.sidebarChannels.find((channel) => channel.id === targetId)!.unread_count = unread;
  scenario.readCursors.set(`channel:${targetId}`, read - 1);
  scenario.exposureContexts.set(`channel:${targetId}`, "contexto-1");
  return { targetId, key: `channel:${targetId}`, scenario, ids: messages.map((m) => m.id) };
}

const recorded = (scenario: MessagingScenario, key: string) => [
  ...(scenario.exposures.get(key) ?? []),
];
const sentIds = (scenario: MessagingScenario) =>
  scenario.requests.exposures.flatMap((request) => request.messageIds);

/** The messages with at least half of themselves in the list's viewport, now. */
function onScreen(page: Page): Promise<string[]> {
  return page.locator(LIST).evaluate((list) => {
    const view = list.getBoundingClientRect();
    return [...list.querySelectorAll<HTMLElement>("[data-message-id]")]
      .filter((row) => {
        const box = row.getBoundingClientRect();
        const shown = Math.min(box.bottom, view.bottom) - Math.max(box.top, view.top);
        return box.height > 0 && shown >= box.height / 2;
      })
      .map((row) => row.dataset.messageId!);
  });
}

const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort();

/** What is on screen has been recorded, and the writer has nothing left to send. */
async function settledOnScreen(page: Page, scenario: MessagingScenario, key: string) {
  await expect
    .poll(
      async () => {
        const shown = await onScreen(page);
        const server = new Set(recorded(scenario, key));
        return shown.length > 0 && shown.every((id) => server.has(id));
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

const stored = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("nchat.chat.pending-exposures.v1"));

const scrollToEnd = (page: Page) =>
  page.locator(LIST).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });

/** The page loses or regains the reader, as the browser would tell it. */
const setFocus = (page: Page, focused: boolean) =>
  page.evaluate((value) => {
    document.hasFocus = () => value;
    window.dispatchEvent(new Event(value ? "focus" : "blur"));
  }, focused);

test.describe("individual exposure (#1364)", () => {
  test("opening records what is on screen and nothing else", async ({ page }, testInfo) => {
    const { targetId, key, scenario } = conversation(testInfo, "open", 20, 40);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByRole("separator", { name: "Novas mensagens" })).toBeInViewport();
    await settledOnScreen(page, scenario, key);
    await page.waitForTimeout(SETTLED);
    expect(sorted(recorded(scenario, key))).toEqual(sorted(await onScreen(page)));
    // One burst, one request; and no id twice.
    expect(sentIds(scenario)).toHaveLength(new Set(sentIds(scenario)).size);
    expect(scenario.requests.exposures.length).toBeLessThanOrEqual(2);
  });

  test("without a context in the sidebar nothing is collected, stored or sent", async ({
    page,
  }, testInfo) => {
    const { targetId, scenario } = conversation(testInfo, "off", 20, 40);
    scenario.exposureContexts.clear();
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByRole("separator", { name: "Novas mensagens" })).toBeInViewport();
    // The cursor goes on as ever.
    await expect.poll(() => scenario.requests.reads.length).toBeGreaterThan(0);
    await page.waitForTimeout(SETTLED);
    expect(scenario.requests.exposures).toEqual([]);
    expect(await stored(page)).toBeNull();
  });

  test("a fast scroll and a jump to the end record only where they stopped", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario, ids } = conversation(testInfo, "jump", 20, 60);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByRole("separator", { name: "Novas mensagens" })).toBeInViewport();
    await settledOnScreen(page, scenario, key);
    const opening = recorded(scenario, key);

    // No row on the way stays anywhere near half a second.
    await page.locator(LIST).evaluate(async (el) => {
      for (let step = 0; step < 5; step += 1) {
        el.scrollTop += el.clientHeight;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    });
    const stopped = await onScreen(page);
    await page.getByRole("button", { name: /^Ir para o final da conversa/ }).click();
    await expect(page.getByText("Mensagem nova 59", { exact: true })).toBeInViewport();
    await settledOnScreen(page, scenario, key);
    await page.waitForTimeout(SETTLED);

    // The cursor says everything was read; exposure says what was shown.
    await expect.poll(() => scenario.readCursors.get(key)).toBe(ids.length - 1);
    const shown = new Set([...opening, ...stopped, ...(await onScreen(page))]);
    expect(recorded(scenario, key).filter((id) => !shown.has(id))).toEqual([]);
    expect(ids.slice(20).filter((id) => !shown.has(id)).length).toBeGreaterThan(20);
    expect(recorded(scenario, key)).toContain(ids.at(-1));
  });

  test("a deep link records the history it shows, and none of the unread below", async ({
    page,
  }, testInfo) => {
    // Few enough not to be virtualized: in a longer one a deep link does not land
    // on its message, with exposure on or off.
    const { targetId, key, scenario, ids } = conversation(testInfo, "deep", 20, 30);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}?message=${ids[5]}`);
    await expect(page.getByText("Mensagem lida 5", { exact: true })).toBeInViewport();
    await expect.poll(() => recorded(scenario, key)).toContain(ids[5]);
    await page.waitForTimeout(SETTLED);
    // Read long ago as far as the cursor goes, and shown only now.
    expect(recorded(scenario, key).filter((id) => id.includes("-nova-"))).toEqual([]);
    expect(scenario.requests.reads).toEqual([]);
  });

  test("a page without focus records nothing until the reader is back", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario } = conversation(testInfo, "focus", 30, 0);
    await page.addInitScript(() => {
      document.hasFocus = () => false;
    });
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByText("Mensagem lida 29", { exact: true })).toBeInViewport();
    await page.waitForTimeout(SETTLED);
    expect(scenario.requests.exposures).toEqual([]);
    // Back for less than half a second, twice: the pieces do not add up.
    for (let i = 0; i < 2; i += 1) {
      await page.evaluate(async () => {
        document.hasFocus = () => true;
        window.dispatchEvent(new Event("focus"));
        await new Promise((resolve) => setTimeout(resolve, 200));
        document.hasFocus = () => false;
        window.dispatchEvent(new Event("blur"));
      });
    }
    await page.waitForTimeout(SETTLED);
    expect(scenario.requests.exposures).toEqual([]);
    await setFocus(page, true);
    await settledOnScreen(page, scenario, key);
  });

  test("leaving a conversation sends what it had, under its own context", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario } = conversation(testInfo, "switch", 30, 0);
    scenario.exposureContexts.set(`dm:${GROUP_DM_ID}`, "contexto-dm");
    scenario.messagesByTarget.set(`dm:${GROUP_DM_ID}`, [
      makeMessage({ id: "dm-1", sender_id: OTHER_USER_ID, body_text: "No grupo" }),
    ]);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByText("Mensagem lida 29", { exact: true })).toBeInViewport();
    // Exposed, and still within the writer's window.
    await expect.poll(() => stored(page)).toContain(targetId);
    await page.locator(`a[href="/chat/dm/${GROUP_DM_ID}"]`).first().click();
    await expect(page.getByText("No grupo", { exact: true })).toBeInViewport();
    await expect.poll(() => recorded(scenario, `dm:${GROUP_DM_ID}`)).toEqual(["dm-1"]);
    await expect.poll(() => recorded(scenario, key).length).toBeGreaterThan(0);
    for (const { targetId: to, context, messageIds, status } of scenario.requests.exposures) {
      expect(status).toBe(204);
      expect(context).toBe(to === targetId ? "contexto-1" : "contexto-dm");
      expect(messageIds.every((id) => id.startsWith(targetId) === (to === targetId))).toBe(true);
    }
  });

  test("two devices record the union, each under its own session's context", async ({
    browser,
  }, testInfo) => {
    const made = conversation(testInfo, "devices", 45, 0);
    const { targetId, key, scenario, ids } = made;
    // The context is per session: another device's server view, one shared store.
    const elsewhere = { ...scenario, exposureContexts: new Map([[key, "contexto-2"]]) };
    const contexts = await Promise.all(
      [scenario, elsewhere].map(() =>
        browser.newContext({ storageState: testInfo.project.use.storageState }),
      ),
    );
    try {
      const [here, there] = await Promise.all(contexts.map((context) => context.newPage()));
      await installMessagingMocks(here, scenario);
      await installMessagingMocks(there, elsewhere);
      await here.goto(`/chat/channel/${targetId}`);
      await settledOnScreen(here, scenario, key);
      const first = recorded(scenario, key);
      await there.goto(`/chat/channel/${targetId}?message=${ids[5]}`);
      await expect.poll(() => recorded(scenario, key)).toContain(ids[5]);
      for (const id of first) expect(recorded(scenario, key)).toContain(id);
      expect(new Set(scenario.requests.exposures.map((request) => request.context))).toEqual(
        new Set(["contexto-1", "contexto-2"]),
      );
      expect(scenario.requests.exposures.every(({ status }) => status === 204)).toBe(true);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });

  /** No request gets out until `back` is called. */
  async function network(page: Page) {
    let down = false;
    let lost = 0;
    await page.route(/\/api\/chat\/(sidebar|channels\/[^/]+\/(exposures|read))$/, (route) => {
      if (!down) return route.fallback();
      if (route.request().url().endsWith("/exposures")) lost += 1;
      return route.abort("internetdisconnected");
    });
    return {
      drop: () => void (down = true),
      restore: () => void (down = false),
      lost: () => lost,
    };
  }

  test("what was shown offline is recorded on reconnection, once", async ({ page }, testInfo) => {
    const { targetId, key, scenario, ids } = conversation(testInfo, "offline", 20, 40);
    await installMessagingMocks(page, scenario);
    const net = await network(page);
    await page.goto(`/chat/channel/${targetId}`);
    await settledOnScreen(page, scenario, key);
    net.drop();
    await scrollToEnd(page);
    await expect.poll(net.lost, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(recorded(scenario, key)).not.toContain(ids.at(-1));
    net.restore();
    await dropWebSocket(page);
    await expect.poll(() => recorded(scenario, key), { timeout: 20_000 }).toContain(ids.at(-1));
    await page.waitForTimeout(SETTLED);
    expect(sentIds(scenario)).toHaveLength(new Set(sentIds(scenario)).size);
  });

  test("what a reload interrupted is recorded after it, from the home", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario, ids } = conversation(testInfo, "reload", 30, 0);
    await installMessagingMocks(page, scenario);
    const net = await network(page);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByText("Mensagem lida 29", { exact: true })).toBeInViewport();
    net.drop();
    await expect.poll(net.lost, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.goto("about:blank");
    net.restore();
    await page.goto("/chat");
    await expect.poll(() => recorded(scenario, key)).toContain(ids.at(-1));
    await expect(page.locator(LIST)).toHaveCount(0);
  });

  test("a revocation while offline discards what was pending, even once access is back", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario, ids } = conversation(testInfo, "revoked", 20, 40);
    await installMessagingMocks(page, scenario);
    const net = await network(page);
    await page.goto(`/chat/channel/${targetId}`);
    await settledOnScreen(page, scenario, key);
    net.drop();
    await scrollToEnd(page);
    await expect.poll(net.lost, { timeout: 15_000 }).toBeGreaterThan(0);
    // The reader leaves this end of the conversation before the server is back.
    await page.locator(LIST).evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(700);
    // Out and in again, on the server: access is whole and the context is another.
    scenario.exposureContexts.set(key, "contexto-novo");
    const before = scenario.requests.exposures.length;
    net.restore();
    await dropWebSocket(page);
    await expect
      .poll(() => scenario.requests.exposures.length, { timeout: 20_000 })
      .toBeGreaterThan(before);
    await page.waitForTimeout(SETTLED);
    const after = scenario.requests.exposures.slice(before);
    expect(new Set(after.map((request) => request.context))).toEqual(new Set(["contexto-novo"]));
    expect(recorded(scenario, key)).not.toContain(ids.at(-1));
    // Shown again under the new access, it counts.
    await scrollToEnd(page);
    await expect.poll(() => recorded(scenario, key)).toContain(ids.at(-1));
  });

  test("a context refused by the server is asked about once and replaced", async ({
    page,
  }, testInfo) => {
    const { targetId, key, scenario } = conversation(testInfo, "stale", 30, 0);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await expect(page.getByText("Mensagem lida 29", { exact: true })).toBeInViewport();
    scenario.exposureContexts.set(key, "contexto-novo");
    await settledOnScreen(page, scenario, key);
    await page.waitForTimeout(SETTLED);
    expect(scenario.requests.exposures.map(({ context, status }) => [context, status])).toEqual([
      ["contexto-1", 409],
      ["contexto-novo", 204],
    ]);
  });

  test("marking as unread takes nothing back and records nothing", async ({ page }, testInfo) => {
    const { targetId, key, scenario } = conversation(testInfo, "unread", 30, 0);
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${targetId}`);
    await settledOnScreen(page, scenario, key);
    const before = sorted(recorded(scenario, key));
    const requests = scenario.requests.exposures.length;
    const row = page.locator("[data-message-id]").filter({ hasText: "Mensagem lida 27" });
    await row.hover();
    await row.getByRole("button", { name: "Mais ações" }).click();
    await page.getByRole("menuitem", { name: "Marcar como não lida" }).click();
    await expect.poll(() => scenario.requests.unreads.length).toBe(1);
    await page.waitForTimeout(SETTLED);
    expect(sorted(recorded(scenario, key))).toEqual(before);
    expect(scenario.requests.exposures).toHaveLength(requests);
    expect(scenario.readCursors.get(key)).toBe(26);
  });
});
