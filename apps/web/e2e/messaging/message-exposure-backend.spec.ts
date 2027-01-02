import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

/**
 * #1226, P3 — historical eligibility with nothing about it mocked: the browser's
 * own writer, the real chat-service and a real PostgreSQL, both disposable. Run it
 * with scripts/testing/message-exposure-e2e.sh; without that backend it is skipped.
 *
 * Only who is signed in is answered here: auth-service is not part of this. The
 * realtime channel is left down on purpose, so every revocation below is one whose
 * event the client never got.
 *
 * The collection gate (#1364, E7) is the real one too: the notice, who was told and
 * the opening are recorded by the operator's own scripts, in this throwaway database.
 */

const backend = process.env.E2E_EXPOSURE_BACKEND ?? "";
const postgres = process.env.E2E_EXPOSURE_POSTGRES ?? "";
const secret = process.env.E2E_EXPOSURE_JWT_SECRET ?? "";

const LIST = ".chat-msg-area__list";
/** The writer's window and some margin: whatever was due has been sent. */
const SETTLED = 3_500;
const MESSAGES = 60;
/** The one the service answers for, from migration chat/000001. */
const WORKSPACE = "00000000-0000-0000-0000-000000000001";

/** Every value interpolated below is a UUID or a literal of this file. */
function sql(statement: string): string {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      postgres,
      "psql",
      "-U",
      "nchat",
      "-d",
      "nchat",
      "-qXAt",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { input: statement, encoding: "utf8" },
  ).trim();
}

/** One of scripts/db, as the operator runs it: the owner of the schema, by psql. */
function script(name: string, variables: Record<string, string>): void {
  const bound = Object.entries(variables).flatMap(([key, value]) => ["-v", `${key}=${value}`]);
  execFileSync(
    "docker",
    [
      "exec",
      postgres,
      ...["psql", "-qX", "-U", "nchat_migrator", "-d", "nchat", ...bound],
      ...["-f", `/nchat/scripts/db/${name}`],
    ],
    { encoding: "utf8", stdio: "pipe" },
  );
}

const RELEASE = `${"a".repeat(40)}:${"c".repeat(64)}`;
const VERSION = "e2e-v1";
const RESPONSIBLE = "responsavel@example.test";
const openCollection = () =>
  script("open-exposure-collection.sql", {
    approval_ref: "#1364-e2e",
    writer_releases: `dev=${RELEASE}`,
  });
const closeCollection = () => script("close-exposure-collection.sql", { reason: "e2e" });
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function accessToken(user: string, session: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: user,
    sid: session,
    jti: randomUUID(),
    iss: "nchat-auth",
    aud: "nchat-api",
    iat: now,
    nbf: now,
  };
  const body = `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url({ ...claims, exp: now + 3600 })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

interface World {
  kind: "channel" | "dm";
  target: string;
  reader: string;
  token: string;
}

/**
 * A reader of their own, in a conversation of 60 messages of somebody else's. They
 * joined after the notice, so they are told on their own, or not at all.
 */
function createWorld(kind: World["kind"], informed = true): World {
  const [target, reader, author, session] = Array.from({ length: 4 }, () => randomUUID());
  const column = kind === "channel" ? "channel_id" : "dm_conversation_id";
  sql(`
    BEGIN;
    UPDATE chat.workspaces SET read_receipts_mode = 'direct_groups_and_channels' WHERE id = '${WORKSPACE}';
    INSERT INTO auth.users(id,email,display_name) VALUES
      ('${reader}','${reader}@example.test','Leitora'), ('${author}','${author}@example.test','Autor');
    INSERT INTO auth.user_sessions(id,user_id,refresh_token_hash,idle_expires_at)
      VALUES('${session}','${reader}','${session}',now() + interval '1 hour');
    INSERT INTO chat.workspace_members(workspace_id,user_id,role)
      VALUES('${WORKSPACE}','${author}','member'), ('${WORKSPACE}','${reader}','member');
    INSERT INTO chat.channels(id,workspace_id,slug,display_name,type)
      SELECT '${target}','${WORKSPACE}','r-${target}','Restrito','private' WHERE '${kind}' = 'channel';
    INSERT INTO chat.channel_members(channel_id,user_id)
      SELECT '${target}', u FROM unnest('{${author},${reader}}'::uuid[]) u WHERE '${kind}' = 'channel';
    INSERT INTO chat.dm_conversations(id,workspace_id,type,title,created_by)
      SELECT '${target}','${WORKSPACE}','group','Restrito','${author}' WHERE '${kind}' = 'dm';
    INSERT INTO chat.dm_members(conversation_id,user_id)
      SELECT '${target}', u FROM unnest('{${author},${reader}}'::uuid[]) u WHERE '${kind}' = 'dm';
    INSERT INTO chat.messages(workspace_id,${column},sender_id,body_text,created_at)
      SELECT '${WORKSPACE}','${target}','${author}','Mensagem ' || i, now() - (100 - i) * interval '1 minute'
      FROM generate_series(1, ${MESSAGES}) i ORDER BY i;
    COMMIT;`);
  if (informed) {
    script("record-read-receipt-notice-recipients.sql", {
      workspace: "default",
      notice_version: VERSION,
      recipients: `${reader}@example.test`,
      delivered_at: ago(0),
      channel: "e2e",
      responsible_email: RESPONSIBLE,
    });
  }
  return { kind, target, reader, token: accessToken(reader, session) };
}

/** The ids PostgreSQL has as shown to the reader, oldest first. */
function recorded({ target, reader }: World): string[] {
  const rows = sql(`
    SELECT m.id FROM chat.message_exposure e
    JOIN chat.messages m ON COALESCE(m.channel_id, m.dm_conversation_id) = COALESCE(e.channel_id, e.dm_conversation_id)
     AND m.message_seq >> 8 = e.block AND get_bit(e.bits, (m.message_seq & 255)::int) = 1
    WHERE e.user_id = '${reader}' AND COALESCE(e.channel_id, e.dm_conversation_id) = '${target}' ORDER BY m.message_seq`);
  return rows ? rows.split("\n") : [];
}

const messageId = ({ target }: World, order: "ASC" | "DESC") =>
  sql(
    `SELECT id FROM chat.messages WHERE COALESCE(channel_id, dm_conversation_id) = '${target}' ORDER BY message_seq ${order} LIMIT 1`,
  );

/** The browser of the reader. `offline` cuts everything, and `statuses` is what the endpoint answered. */
async function open(page: Page, world: World) {
  const state = { offline: false, lost: 0, refused: false, statuses: [] as number[] };
  await page.addInitScript((token) => sessionStorage.setItem("nchat_at", token), world.token);
  await page.route(/\/api\//, (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/auth/me/whats-new/*", (route) =>
    route.fulfill({ json: { data: { show: false } } }),
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { data: { id: world.reader, display_name: "Leitora" } } }),
  );
  await page.route("**/api/chat/**", async (route) => {
    const url = new URL(route.request().url());
    const exposures = url.pathname.endsWith("/exposures");
    if (state.offline) {
      if (exposures) state.lost += 1;
      return route.abort("internetdisconnected");
    }
    const response = await route.fetch({
      url: `${backend}${url.pathname}${url.search}`,
    });
    if (exposures) state.statuses.push(response.status());
    if (/\/(read|exposures)$/.test(url.pathname) && response.status() === 404) state.refused = true;
    return route.fulfill({ response });
  });
  // Served only where Valkey is, and the sidebar does not load without it.
  await page.route("**/api/chat/channel-categories", (route) =>
    route.fulfill({ json: { data: { groups: [] } } }),
  );
  // On the oldest message, so that the last one is still to be shown.
  await page.goto(`/chat/${world.kind}/${world.target}?message=${messageId(world, "ASC")}`);
  return state;
}

const scrollTo = (page: Page, end: boolean) =>
  page.locator(LIST).evaluate((el, bottom) => {
    el.scrollTop = bottom ? el.scrollHeight : 0;
  }, end);

const lastMessage = (page: Page) => page.getByText(`Mensagem ${MESSAGES}`, { exact: true });
/** Again until it is there: a list still loading its pages takes the reader elsewhere. */
const showLast = (page: Page) =>
  expect(async () => {
    await scrollTo(page, true);
    await expect(lastMessage(page)).toBeInViewport({ timeout: 500 });
  }).toPass({ timeout: 15_000 });

/** What changes access, and what undoes it, by the conversation's kind. */
const membership = ({ kind, target, reader }: World) =>
  kind === "channel"
    ? {
        cut: `DELETE FROM chat.channel_members WHERE channel_id = '${target}' AND user_id = '${reader}'`,
        restore: `INSERT INTO chat.channel_members(channel_id,user_id) VALUES('${target}','${reader}')`,
      }
    : {
        cut: `UPDATE chat.dm_members SET status = 'left', left_at = now() WHERE conversation_id = '${target}' AND user_id = '${reader}'`,
        restore: `UPDATE chat.dm_members SET status = 'active', left_at = NULL WHERE conversation_id = '${target}' AND user_id = '${reader}'`,
      };
const column = (table: string, id: string, name: string, cut: string, restore: string) => ({
  cut: `UPDATE ${table} SET ${name} = '${cut}' WHERE ${id}`,
  restore: `UPDATE ${table} SET ${name} = '${restore}' WHERE ${id}`,
});
const revocations: Record<string, (world: World) => { cut: string; restore: string }> = {
  "leaving and coming back": membership,
  "suspension and reactivation": ({ reader }) =>
    column("chat.workspace_members", `user_id = '${reader}'`, "status", "suspended", "active"),
  "a policy closed and reopened": () =>
    column(
      "chat.workspaces",
      `id = '${WORKSPACE}'`,
      "read_receipts_mode",
      "disabled",
      "direct_groups_and_channels",
    ),
};

test.describe("historical eligibility against the real backend (#1226)", () => {
  // One workspace, whose policy some of them change.
  test.describe.configure({ mode: "serial", timeout: 90_000 });
  test.skip(!backend, "needs scripts/testing/message-exposure-e2e.sh");
  test.beforeAll(() => {
    if (!backend) return;
    sql(
      `INSERT INTO auth.users(id,email,display_name) VALUES('${randomUUID()}','${RESPONSIBLE}','Responsável')`,
    );
    script("record-read-receipt-notice.sql", {
      workspace: "default",
      notice_version: VERSION,
      mode: "direct_groups_and_channels",
      reader_names: "false",
      published_at: ago(8),
      channel: "e2e",
      responsible_email: RESPONSIBLE,
    });
    openCollection();
  });
  // A request still being answered when a test ends is no failure of it.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

  for (const kind of ["channel", "dm"] as const) {
    for (const [name, revocation] of Object.entries(revocations)) {
      test(`${kind}: ${name} while offline drops what was pending and keeps the rest`, async ({
        page,
      }) => {
        const world = createWorld(kind);
        const { cut, restore } = revocation(world);
        const last = messageId(world, "DESC");
        const state = await open(page, world);
        await expect.poll(() => recorded(world).length, { timeout: 15_000 }).toBeGreaterThan(0);
        await page.waitForTimeout(SETTLED);
        const before = recorded(world);
        expect(before).not.toContain(last);

        state.offline = true;
        await showLast(page);
        await expect.poll(() => state.lost, { timeout: 15_000 }).toBeGreaterThan(0);
        sql(cut);
        sql(restore);
        await scrollTo(page, false);
        await expect(lastMessage(page)).not.toBeInViewport();
        const answered = state.statuses.length;
        state.offline = false;
        await expect.poll(() => state.statuses.slice(answered), { timeout: 30_000 }).toContain(409);
        await page.waitForTimeout(SETTLED);
        const after = recorded(world);
        expect(after).toEqual(expect.arrayContaining(before));
        expect(after).not.toContain(last);

        // Shown again, under the context of now, it counts.
        await page.goto(`/chat/${world.kind}/${world.target}`);
        await showLast(page);
        await expect.poll(() => recorded(world), { timeout: 15_000 }).toContain(last);
      });
    }

    test(`${kind}: removed for good, nothing more is recorded and nothing is lost`, async ({
      page,
    }) => {
      const world = createWorld(kind);
      const state = await open(page, world);
      await expect.poll(() => recorded(world).length, { timeout: 15_000 }).toBeGreaterThan(0);
      await page.waitForTimeout(SETTLED);
      const before = recorded(world);
      sql(membership(world).cut);
      const answered = state.statuses.length;
      await scrollTo(page, true);
      // Whichever of the two asks first is refused, and may well be the last.
      await expect.poll(() => state.refused, { timeout: 15_000 }).toBe(true);
      await page.waitForTimeout(SETTLED);
      expect(state.statuses.slice(answered)).not.toContain(204);
      expect(recorded(world)).toEqual(before);
    });
  }

  /** Reads to the end on a fresh page, waits for whatever was due, and says what was sent. */
  async function readAll(page: Page, world: World) {
    const state = await open(page, world);
    await showLast(page);
    await page.waitForTimeout(SETTLED);
    return state;
  }

  test("somebody who was not told reads as ever and nothing is collected (#1364, E7)", async ({
    page,
  }) => {
    const world = createWorld("channel", false);
    const state = await readAll(page, world);
    expect(state.statuses).toEqual([]);
    expect(recorded(world)).toEqual([]);
  });

  test("the policy goes no wider than the notice while the gate is open (#1364, E7)", () => {
    createWorld("channel");
    const names = (on: boolean) =>
      sql(
        `UPDATE chat.workspaces SET read_receipts_reader_names = ${on} WHERE id = '${WORKSPACE}'`,
      );
    expect(() => names(true)).toThrow(/no notice of this read receipt scope/);
    names(false);
  });

  test("closing stops the collection at once, without a restart, and erases nothing (#1364, E7)", async ({
    page,
  }) => {
    const world = createWorld("dm");
    await open(page, world);
    await expect.poll(() => recorded(world).length, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(SETTLED);
    const before = recorded(world);
    const last = messageId(world, "DESC");
    expect(before).not.toContain(last);
    closeCollection();
    try {
      await showLast(page);
      await page.waitForTimeout(SETTLED);
      expect(recorded(world)).toEqual(before);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      expect((await readAll(page, world)).statuses).toEqual([]);
      expect(recorded(world)).toEqual(before);
    } finally {
      openCollection();
    }
    await page.goto(`/chat/${world.kind}/${world.target}`);
    await showLast(page);
    await expect.poll(() => recorded(world), { timeout: 15_000 }).toContain(last);
  });
});
