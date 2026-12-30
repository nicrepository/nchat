import { expect, test, type Page } from "@playwright/test";
import { redesign } from "./helpers/look";

/**
 * The redesign switch and its theme, in a real browser (issue #1383): what jsdom
 * cannot show is the first paint, the system preference and a second tab.
 */

const look = (page: Page) =>
  page.evaluate(() => ({ ...document.documentElement.dataset }) as Record<string, string>);

const background = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

const LIGHT = "rgb(236, 234, 245)";
const DARK = "rgb(35, 31, 49)";

async function mockAccount(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem("nchat_at", "e2e-at"));
  const json = (data: unknown) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data }),
  });
  await page.route("**/api/auth/me", (route) =>
    route.fulfill(json({ id: "e2e-user", display_name: "E2E User" })),
  );
  await page.route("**/api/auth/me/whats-new/*", (route) => route.fulfill(json({ show: false })));
  await page.route("**/api/chat/sidebar", (route) =>
    route.fulfill(
      json({
        current_user_id: "e2e-user",
        workspace: { id: "e2e-workspace", name: "E2E", slug: "e2e" },
        channels: [],
        dm_conversations: [],
      }),
    ),
  );
  await page.route("**/api/chat/channel-categories", (route) =>
    route.fulfill(json({ groups: [] })),
  );
}

test.describe("a browser that never chose", () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test("starts in the redesign", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/login");
    await expect(page.getByRole("button", { name: "Entrar", exact: true })).toBeVisible();
    expect(await look(page)).toEqual({ ui: "redesign", theme: "dark" });
    expect(await background(page)).toBe(DARK);
  });
});

test("the previous look is untouched for whoever chose it", async ({ page }) => {
  test.skip(redesign, "the switch is already on");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/login");
  await expect(page.getByRole("button", { name: "Entrar", exact: true })).toBeVisible();
  expect(await look(page)).toEqual({});
  expect(await background(page)).toBe("rgb(246, 250, 251)");
});

test("the theme is on the page before the application runs", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  // The bundle never arrives: whatever is painted now is the first paint.
  await page.route("**/src/main.tsx*", (route) => route.abort());
  await page.goto("/login?visual=novo");
  expect(await look(page)).toEqual({ ui: "redesign", theme: "dark" });
  expect(new URL(page.url()).search).toBe("");
});

test("follows the system live, and a reload keeps the redesign", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/login?visual=novo");
  await expect.poll(() => background(page)).toBe(LIGHT);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => background(page)).toBe(DARK);
  await page.reload();
  await expect.poll(() => background(page)).toBe(DARK);
});

test("theme choice applies at once, reaches other tabs and has a way back", async ({
  page,
  context,
}) => {
  await mockAccount(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/profile?visual=novo");
  const other = await context.newPage();
  await other.goto("/login");

  await page.getByRole("radio", { name: "Escuro" }).check();
  await expect.poll(() => background(page)).toBe(DARK);
  await expect.poll(() => background(other)).toBe(DARK);

  await page.reload();
  await expect(page.getByRole("radio", { name: "Escuro" })).toBeChecked();

  await page.getByRole("button", { name: "Voltar ao visual anterior" }).click();
  await expect(page.getByRole("radio", { name: "Escuro" })).toBeHidden();
  expect(await look(page)).toEqual({});
  await expect.poll(() => look(other)).toEqual({});
  await page.reload();
  expect(await look(page)).toEqual({});

  await page.getByRole("button", { name: "Usar o visual novo" }).click();
  await expect.poll(() => background(other)).toBe(DARK);
});

for (const width of [360, 834, 1440]) {
  test(`the appearance section fits at ${width}px`, async ({ page }) => {
    await mockAccount(page);
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/profile?visual=novo");
    const section = page.getByRole("region", { name: "Aparência" });
    await section.scrollIntoViewIfNeeded();
    const box = await section.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  });
}
