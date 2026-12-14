import { expect, test, type Page } from "@playwright/test";

import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  installMessagingMocks,
  makeMessage,
} from "./helpers/messagingApi";

interface AuthHarnessState {
  currentAccount: "A" | "B";
  loggedOut: boolean;
  logoutStatus: number;
  refreshDelayMs: number;
}

async function installLogoutAuthRoutes(
  page: Page,
  state: AuthHarnessState,
  channelId: string,
  userAMsgText: string,
  userBMsgText: string,
) {
  await page.route("**/api/auth/login", async (route) => {
    const body = route.request().postDataJSON() as { email?: string };
    state.currentAccount = body.email?.includes("userb") ? "B" : "A";
    state.loggedOut = false;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        access_token: state.currentAccount === "A" ? "token-user-a" : "token-user-b",
        token_type: "Bearer",
        expires_in: 900,
        user: {
          id: state.currentAccount === "A" ? CURRENT_USER_ID : OTHER_USER_ID,
          email: state.currentAccount === "A" ? "usera@example.test" : "userb@example.test",
          display_name: state.currentAccount === "A" ? CURRENT_USER_NAME : OTHER_USER_NAME,
          must_change_password: false,
        },
      }),
    });
  });

  await page.route("**/api/auth/refresh", async (route) => {
    if (state.refreshDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.refreshDelayMs));
    }
    if (state.loggedOut) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "invalid_refresh_token", message: "revoked" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        access_token: state.currentAccount === "A" ? "token-user-a-ref" : "token-user-b-ref",
        token_type: "Bearer",
        expires_in: 900,
      }),
    });
  });

  await page.route("**/api/auth/logout", async (route) => {
    if (state.logoutStatus >= 500) {
      await route.fulfill({
        status: state.logoutStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "service_unavailable", message: "down" }),
      });
      return;
    }
    state.loggedOut = true;
    await route.fulfill({ status: 204 });
  });

  await page.route("**/api/auth/me", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          id: state.currentAccount === "A" ? CURRENT_USER_ID : OTHER_USER_ID,
          email: state.currentAccount === "A" ? "usera@example.test" : "userb@example.test",
          display_name: state.currentAccount === "A" ? CURRENT_USER_NAME : OTHER_USER_NAME,
        },
      }),
    });
  });

  await page.route("**/api/chat/sidebar", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          current_user_id: state.currentAccount === "A" ? CURRENT_USER_ID : OTHER_USER_ID,
          workspace: { id: "e2e-workspace", name: "E2E", slug: "e2e" },
          channels: [
            {
              id: channelId,
              workspace_id: "e2e-workspace",
              name: "geral",
              type: "public",
              unread_count: 0,
            },
          ],
          dm_conversations: [],
        },
      }),
    });
  });

  await page.route(`**/api/chat/channels/${channelId}/messages**`, async (route) => {
    const msgText = state.currentAccount === "A" ? userAMsgText : userBMsgText;
    const senderId = state.currentAccount === "A" ? CURRENT_USER_ID : OTHER_USER_ID;
    const senderName = state.currentAccount === "A" ? CURRENT_USER_NAME : OTHER_USER_NAME;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          messages: [
            makeMessage({
              id: `${channelId}-${state.currentAccount}`,
              channel_id: channelId,
              sender_id: senderId,
              sender_display_name: senderName,
              body_text: msgText,
            }),
          ],
          has_more: false,
        },
      }),
    });
  });
}

async function signInAs(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("E-mail corporativo").fill(email);
  await page.getByLabel("Senha").fill("password-123");
  await page.getByRole("button", { name: /^Entrar$/i }).click();
  await expect(page).toHaveURL(/\/chat/);
}

async function openSidebarIfDrawer(page: Page) {
  const toggle = page.getByTestId("chat-nav-toggle");
  if (await toggle.isVisible()) {
    const expanded = await toggle.getAttribute("aria-expanded");
    if (expanded !== "true") await toggle.click();
  }
}

test.describe("logoff seguro da sessão", () => {
  test("encerra sessão via teclado em Sair, bloqueia back/reload/deep-link e preserva histórico replace", async ({
    page,
  }) => {
    const state: AuthHarnessState = {
      currentAccount: "A",
      loggedOut: false,
      logoutStatus: 204,
      refreshDelayMs: 0,
    };
    const channelId = "logout-ch-1";
    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "geral",
      messages: [makeMessage({ id: "m1", body_text: "Segredo Conta A" })],
    });
    await installMessagingMocks(page, scenario, { startSignedOut: true });
    await installLogoutAuthRoutes(page, state, channelId, "Segredo Conta A", "Mensagem Conta B");

    await signInAs(page, "usera@example.test");
    await page.goto(`/chat/channel/${channelId}`);
    await expect(page.getByText("Segredo Conta A")).toBeVisible();

    const logoutPromise = page.waitForRequest("**/api/auth/logout");
    const menuTrigger = page.getByRole("button", { name: "Menu da conta" });
    await menuTrigger.click();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Sair" })).toBeFocused();
    await page.keyboard.press("Enter");

    await logoutPromise;
    await expect(page).toHaveURL("/login");
    expect(state.loggedOut).toBe(true);
    expect(await page.evaluate(() => sessionStorage.getItem("nchat_at"))).toBeNull();

    // Back, reload and direct deep link must stay unauthenticated without leaking Account A.
    await page.goBack();
    await expect(page).toHaveURL("/login");
    await page.reload();
    await expect(page).toHaveURL("/login");

    await page.goto(`/chat/channel/${channelId}`);
    await expect(page).toHaveURL("/login");
    await expect(page.getByText("Segredo Conta A")).toHaveCount(0);
  });

  test("funciona em viewport mobile 390px via drawer da sidebar", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state: AuthHarnessState = {
      currentAccount: "A",
      loggedOut: false,
      logoutStatus: 204,
      refreshDelayMs: 0,
    };
    const scenario = createScenario({
      kind: "channel",
      targetId: "logout-mob-1",
      targetName: "geral",
      messages: [],
    });
    await installMessagingMocks(page, scenario, { startSignedOut: true });
    await installLogoutAuthRoutes(page, state, "logout-mob-1", "Oi", "Oi B");

    await signInAs(page, "usera@example.test");
    await openSidebarIfDrawer(page);
    await page.getByRole("button", { name: "Menu da conta" }).click();
    await page.getByRole("menuitem", { name: "Sair" }).click();

    await expect(page).toHaveURL("/login");
    expect(state.loggedOut).toBe(true);
  });

  test("em falha 503 de revogação remota, encerra localmente e avisa em /login", async ({
    page,
  }) => {
    const state: AuthHarnessState = {
      currentAccount: "A",
      loggedOut: false,
      logoutStatus: 503,
      refreshDelayMs: 0,
    };
    const scenario = createScenario({
      kind: "channel",
      targetId: "logout-fail-1",
      targetName: "geral",
      messages: [],
    });
    await installMessagingMocks(page, scenario, { startSignedOut: true });
    await installLogoutAuthRoutes(page, state, "logout-fail-1", "Oi", "Oi B");

    await signInAs(page, "usera@example.test");
    await page.getByRole("button", { name: "Menu da conta" }).click();
    await page.getByRole("menuitem", { name: "Sair" }).click();

    await expect(page).toHaveURL("/login");
    await expect(page.getByTestId("logout-unconfirmed-notice")).toBeVisible();
    await expect(page.getByTestId("logout-unconfirmed-notice")).toContainText(
      /não foi possível confirmar a revogação no servidor/i,
    );
    expect(await page.evaluate(() => sessionStorage.getItem("nchat_at"))).toBeNull();
  });

  test("converge logoff entre múltiplas abas e isola rascunho entre Conta A e Conta B", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    const state: AuthHarnessState = {
      currentAccount: "A",
      loggedOut: false,
      logoutStatus: 204,
      refreshDelayMs: 0,
    };
    const channelId = "logout-tabs-1";

    for (const p of [tabA, tabB]) {
      const scenario = createScenario({
        kind: "channel",
        targetId: channelId,
        targetName: "geral",
        messages: [],
      });
      await installMessagingMocks(p, scenario, { startSignedOut: true });
      await installLogoutAuthRoutes(p, state, channelId, "Privado Conta A", "Oi Conta B");
    }

    await signInAs(tabA, "usera@example.test");
    await tabA.goto(`/chat/channel/${channelId}`);
    const composer = tabA.getByTestId("chat-composer-input");
    await expect(composer).toBeVisible();
    await composer.click();
    await tabA.keyboard.insertText("rascunho secreto da Conta A");
    await expect(composer).toContainText("rascunho secreto da Conta A");

    await signInAs(tabB, "usera@example.test");
    await expect(tabB.getByTestId("chat-shell")).toBeVisible();

    // Logout triggered in Tab A closes Tab B via BroadcastChannel too.
    await tabA.getByRole("button", { name: "Menu da conta" }).click();
    await tabA.getByRole("menuitem", { name: "Sair" }).click();

    await expect(tabA).toHaveURL("/login");
    await expect(tabB).toHaveURL("/login");

    // Account B signing in on Tab A never inherits Account A's draft or messages.
    await signInAs(tabA, "userb@example.test");
    await tabA.goto(`/chat/channel/${channelId}`);
    await expect(tabA.getByText("Oi Conta B")).toBeVisible();
    await expect(tabA.getByText("Privado Conta A")).toHaveCount(0);
    await expect(tabA.getByTestId("chat-composer-input")).not.toContainText(
      "rascunho secreto da Conta A",
    );

    await context.close();
  });

  test("refresh lento em voo resolvido após Sair não ressuscita sessão", async ({ page }) => {
    const state: AuthHarnessState = {
      currentAccount: "A",
      loggedOut: false,
      logoutStatus: 204,
      refreshDelayMs: 300,
    };
    const scenario = createScenario({
      kind: "channel",
      targetId: "logout-race-1",
      targetName: "geral",
      messages: [],
    });
    await installMessagingMocks(page, scenario, { startSignedOut: true });
    await installLogoutAuthRoutes(page, state, "logout-race-1", "Oi", "Oi B");
    await signInAs(page, "usera@example.test");
    await expect(
      page.getByRole("region", { name: "Canais" }).getByRole("option").first(),
    ).toBeVisible();

    // Next sidebar request (after reload) returns 401 so authenticatedFetch triggers a slow /api/auth/refresh.
    let sidebarHits = 0;
    await page.route("**/api/chat/sidebar", async (route) => {
      sidebarHits += 1;
      if (sidebarHits === 1) {
        await route.fulfill({ status: 401 });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            current_user_id: CURRENT_USER_ID,
            workspace: { id: "e2e-workspace", name: "E2E", slug: "e2e" },
            channels: [],
            dm_conversations: [],
          },
        }),
      });
    });

    const events: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/auth/refresh")) events.push("refresh");
      if (req.url().includes("/api/auth/logout")) events.push("logout");
    });

    // Reload triggers /api/chat/sidebar -> 401 -> slow in-flight /api/auth/refresh; user clicks Sair mid-refresh.
    const refreshReq = page.waitForRequest("**/api/auth/refresh");
    await page.reload();
    await refreshReq;

    const logoutRes = page.waitForResponse("**/api/auth/logout");
    await page.getByRole("button", { name: "Menu da conta" }).click();
    await page.getByRole("menuitem", { name: "Sair" }).click();

    await logoutRes;
    await expect(page).toHaveURL("/login");
    expect(state.loggedOut).toBe(true);
    expect(events).toEqual(["refresh", "logout"]);
    expect(await page.evaluate(() => sessionStorage.getItem("nchat_at"))).toBeNull();
  });
});
