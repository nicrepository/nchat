import { expect, test, type Page } from "@playwright/test";

/**
 * The pages outside the conversation with the redesign on (issue #1388). What
 * they do has its suites with the current look; this one holds what only a
 * browser can tell: that the table becomes a list, that nothing leaves the
 * screen, and that a refused login still says so.
 */

async function openUsers(page: Page) {
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/auth/refresh", (route) =>
    route.fulfill({
      json: { access_token: "e2e-at", refresh_token: "e2e-rt", token_type: "Bearer" },
    }),
  );
  await page.route("**/api/auth/admin/users**", (route) =>
    route.fulfill({
      json: {
        data: {
          data: [
            {
              id: "u1",
              display_name: "Ana Prado",
              email: "um.endereco.bem.comprido.para.a.tela@example.test",
              status: "active",
              auth_source: "local",
              created_at: "2026-01-05T09:00:00Z",
              role: "user",
            },
            {
              id: "u2",
              display_name: "Bia Nunes",
              email: "bia@example.test",
              status: "suspended",
              auth_source: "local",
              created_at: "2026-01-05T09:00:00Z",
              role: "user",
            },
          ],
          pagination: { limit: 50, next_cursor: null, has_more: false },
        },
      },
    }),
  );
  await page.goto("/admin/users?visual=novo");
  await expect(page.getByText("Ana Prado")).toBeVisible();
}

for (const width of [834, 360]) {
  test(`at ${width}px the users are a list that keeps every fact on screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openUsers(page);
    await expect(page.getByText("Criado em")).toBeHidden();
    const table = page.getByRole("table");
    for (const text of [/bem\.comprido/, "bia@example.test", /Suspenso$/]) {
      await expect(table.getByText(text)).toBeInViewport({ ratio: 1 });
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  });
}

test("on a phone the admin has a way back to the conversations", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openUsers(page);
  const back = page.getByRole("link", { name: "Voltar às conversas" });
  await expect(back).toBeInViewport({ ratio: 1 });
  await expect(back).toHaveAttribute("href", "/chat");
});

test("a refused login is announced and the fields keep what was typed", async ({ page }) => {
  await page.route("**/api/auth/**", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: "invalid_credentials", message: "Invalid credentials" } },
    }),
  );
  await page.goto("/login?visual=novo");
  await page.getByLabel("E-mail corporativo").fill("e2e-user@example.test");
  await page.getByLabel("Senha", { exact: true }).fill("wrong");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("E-mail ou senha inválidos. Tente novamente.");
  await expect(page.getByLabel("E-mail corporativo")).toHaveValue("e2e-user@example.test");
});
