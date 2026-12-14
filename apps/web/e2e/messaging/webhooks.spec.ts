import { expect, test, type Page } from "@playwright/test";

import { captureBrowserErrors, expectNoUnexpectedBrowserErrors } from "../helpers/browserErrors";
import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  channelDetailsFixture,
  channelRosterFixture,
  createScenario,
  directProfileFixture,
  emitMessageCreated,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "../helpers/messagingApi";

interface MockWebhook {
  id: string;
  direction: "incoming" | "outgoing";
  name: string;
  target_url?: string;
  events: string[];
  credential_hint: string;
  enabled: boolean;
  consent_status: "not_required" | "pending" | "approved" | "revoked";
  health: "active" | "failing" | "auto_disabled";
  consecutive_failures: number;
  last_delivery_at?: string;
  last_delivery_status?: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  can_edit: boolean;
  can_delete: boolean;
  can_decide_consent: boolean;
}

async function installWebhookRoutes(page: Page, initial: MockWebhook[], isDM: boolean) {
  let seq = 1;
  const hooks: MockWebhook[] = [...initial];
  const prefix = isDM ? "dm" : "channels";

  await page.route(`**/api/chat/${prefix}/*/webhooks`, async (route) => {
    if (route.request().method() === "GET") {
      const activeCount = hooks.filter(
        (h) =>
          h.enabled && (h.consent_status === "not_required" || h.consent_status === "approved"),
      ).length;
      const pendingCount = hooks.filter((h) => h.consent_status === "pending").length;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            can_manage: true,
            is_dm: isDM,
            active_count: activeCount,
            pending_consent_count: pendingCount,
            webhooks: hooks,
          },
        }),
      });
      return;
    }

    const body = route.request().postDataJSON() as {
      direction: "incoming" | "outgoing";
      name: string;
      target_url?: string;
      events?: string[];
    };
    const now = "2026-10-01T12:00:00.000Z";
    const id = `wh-e2e-${seq++}`;
    const created: MockWebhook = {
      id,
      direction: body.direction,
      name: body.name,
      target_url: body.target_url || undefined,
      events: body.events ?? [],
      credential_hint: `nchat_whk_00${seq}…`,
      enabled: true,
      consent_status: isDM ? "pending" : "not_required",
      health: "active",
      consecutive_failures: 0,
      created_by: CURRENT_USER_ID,
      created_at: now,
      updated_at: now,
      can_edit: true,
      can_delete: true,
      can_decide_consent: false,
    };
    hooks.push(created);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          webhook: created,
          secret: `nchat_whk_secret_${seq}`,
          ...(created.direction === "incoming"
            ? { incoming_url: `/api/chat/integrations/webhooks/incoming/${id}` }
            : {}),
        },
      }),
    });
  });

  await page.route(`**/api/chat/${prefix}/*/webhooks/*`, async (route) => {
    const parts = route.request().url().split("/");
    const id = parts[parts.length - 1];
    const target = hooks.find((h) => h.id === id);
    if (!target) {
      await route.fulfill({ status: 404 });
      return;
    }
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON() as { enabled?: boolean };
      if (typeof patch.enabled === "boolean") target.enabled = patch.enabled;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: target }),
      });
      return;
    }
    if (route.request().method() === "DELETE") {
      const idx = hooks.findIndex((h) => h.id === id);
      hooks.splice(idx, 1);
      await route.fulfill({ status: 204 });
    }
  });

  await page.route(`**/api/chat/${prefix}/*/webhooks/*/test`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { success: true, status_code: 200, latency_ms: 19 } }),
    });
  });

  await page.route(`**/api/chat/${prefix}/*/webhooks/*/rotate-secret`, async (route) => {
    const parts = route.request().url().split("/");
    const id = parts[parts.length - 2];
    const target = hooks.find((h) => h.id === id);
    if (!target) {
      await route.fulfill({ status: 404 });
      return;
    }
    seq++;
    target.credential_hint = `nchat_whk_rot${seq}…`;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { webhook: target, secret: `nchat_whk_rotated_${seq}` },
      }),
    });
  });

  await page.route(`**/api/chat/${prefix}/*/webhooks/*/consent`, async (route) => {
    const parts = route.request().url().split("/");
    const id = parts[parts.length - 2];
    const target = hooks.find((h) => h.id === id);
    if (!target) {
      await route.fulfill({ status: 404 });
      return;
    }
    const body = route.request().postDataJSON() as { approved: boolean };
    target.consent_status = body.approved ? "approved" : "revoked";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: target }),
    });
  });
}

test.describe("webhooks de entrada e saída", () => {
  test("cria incoming, recebe mensagem de integração, cria outgoing, testa, pausa, rotaciona e exclui", async ({
    page,
  }, testInfo) => {
    captureBrowserErrors(page);
    const channelId = uniqueId(testInfo, "webhooks-ch");
    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Deploys",
      messages: [makeMessage({ id: `${channelId}-m1`, body_text: "Canal pronto" })],
    });
    const channel = scenario.sidebarChannels.find((c) => c.id === channelId)!;
    scenario.channelDetails.set(
      channelId,
      channelDetailsFixture(
        channel,
        [
          {
            user_id: CURRENT_USER_ID,
            display_name: CURRENT_USER_NAME,
            role: "moderator",
            presence: "online",
          },
        ],
        1,
      ),
    );
    scenario.channelRosters.set(
      channelId,
      channelRosterFixture(
        [{ user_id: CURRENT_USER_ID, display_name: CURRENT_USER_NAME, role: "moderator" }],
        1,
      ),
    );

    await installMessagingMocks(page, scenario);
    await installWebhookRoutes(page, [], false);
    await page.goto(`/chat/channel/${channelId}`);

    await page.getByRole("button", { name: "Detalhes do canal", exact: true }).click();
    const section = page.getByTestId("chat-webhooks-section");
    await expect(section).toBeVisible();

    // Criar incoming webhook e validar segredo + URL exibidos uma única vez.
    await page.getByTestId("chat-webhooks-new").click();
    await section.getByLabel("Nome da integração").fill("GitHub CI");
    await section.getByRole("button", { name: "Criar webhook" }).click();
    await expect(page.getByTestId("chat-webhook-secret-value")).toContainText("nchat_whk_secret_");
    await expect(page.getByTestId("chat-webhook-incoming-url")).toContainText(
      "/api/chat/integrations/webhooks/incoming/",
    );
    await expect(page.getByTestId("chat-webhooks-active-indicator")).toContainText(
      "1 integração(ões) ativa(s)",
    );
    await section.getByRole("button", { name: "Entendi, fechar" }).click();

    // Mensagem vinda do webhook aparece com badge Integração e sem impersonar pessoa.
    await emitMessageCreated(page, scenario, {
      kind: "channel",
      targetId: channelId,
      message: makeMessage({
        id: `${channelId}-wh-msg`,
        sender_id: "wh-e2e-1",
        sender_display_name: "GitHub CI",
        is_integration: true,
        body_text: "Build #42 publicado",
      }),
    });
    const bubble = messageBubble(page, `${channelId}-wh-msg`);
    await expect(bubble).toBeVisible();
    await expect(bubble).toContainText("Build #42 publicado");
    await expect(bubble.getByTestId("chat-msg-integration-badge")).toHaveText("Integração");

    // Criar outgoing webhook, testar entrega manual, pausar, rotacionar e excluir.
    await page.getByTestId("chat-webhooks-new").click();
    await section.getByLabel("Tipo de webhook").selectOption("outgoing");
    await section.getByLabel("Nome da integração").fill("Alerta Ops");
    await section.getByLabel("URL de destino (HTTPS)").fill("https://hooks.example.com/ops");
    await section.getByRole("button", { name: "Criar webhook" }).click();
    await expect(page.getByTestId("chat-webhook-secret-value")).toContainText("nchat_whk_secret_");
    await section.getByRole("button", { name: "Entendi, fechar" }).click();

    const outCard = page.getByTestId("chat-webhook-card-wh-e2e-2");
    await outCard.getByRole("button", { name: "Enviar evento de teste" }).click();
    await expect(outCard.getByTestId("chat-webhook-test-result")).toContainText("HTTP 200");

    await outCard.getByRole("button", { name: "Desabilitar" }).click();
    await expect(outCard).toContainText("Pausado");

    await outCard.getByRole("button", { name: "Rotacionar segredo" }).click();
    await outCard.getByRole("button", { name: "Confirmar rotação" }).click();
    await expect(page.getByTestId("chat-webhook-secret-value")).toContainText("nchat_whk_rotated_");
    await section.getByRole("button", { name: "Entendi, fechar" }).click();

    await outCard.getByRole("button", { name: "Excluir" }).click();
    await outCard.getByRole("button", { name: "Confirmar exclusão" }).click();
    await expect(outCard).toHaveCount(0);
    expectNoUnexpectedBrowserErrors(page);
  });

  test("valida consentimento explícito e indicador em DM", async ({ page }, testInfo) => {
    captureBrowserErrors(page);
    const dmId = uniqueId(testInfo, "webhooks-dm");
    const scenario = createScenario({
      kind: "dm",
      conversationType: "direct",
      targetId: dmId,
      targetName: OTHER_USER_NAME,
      messages: [makeMessage({ id: `${dmId}-m1`, body_text: "Oi" })],
    });
    scenario.directProfiles.set(
      dmId,
      directProfileFixture(dmId, {
        user_id: OTHER_USER_ID,
        display_name: OTHER_USER_NAME,
        email: "other@nic-labs.test",
        presence: "online",
      }),
    );
    const pendingHook: MockWebhook = {
      id: "wh-dm-1",
      direction: "outgoing",
      name: "CRM Sync",
      target_url: "https://crm.example.com/hook",
      events: ["message.created"],
      credential_hint: "nchat_whk_dm1…",
      enabled: true,
      consent_status: "pending",
      health: "active",
      consecutive_failures: 0,
      created_by: OTHER_USER_ID,
      created_at: "2026-10-01T12:00:00.000Z",
      updated_at: "2026-10-01T12:00:00.000Z",
      can_edit: false,
      can_delete: true,
      can_decide_consent: true,
    };

    await installMessagingMocks(page, scenario);
    await installWebhookRoutes(page, [pendingHook], true);
    await page.goto(`/chat/dm/${dmId}`);

    await page
      .getByRole("button", { name: `Abrir perfil de ${OTHER_USER_NAME}`, exact: true })
      .click();
    await expect(page.getByTestId("chat-webhooks-active-indicator")).toContainText(
      "aguardando consentimento",
    );
    await page.getByRole("button", { name: "Aprovar integração" }).click();
    await expect(page.getByTestId("chat-webhooks-active-indicator")).toContainText(
      "1 integração(ões) ativa(s) nesta conversa (mensagens podem ser integradas externamente)",
    );
    expectNoUnexpectedBrowserErrors(page);
  });
});
