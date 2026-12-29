/**
 * Agendamento de mensagens (issue #1367), como quem escreve vê.
 *
 * O servidor é simulado com estado: o que é agendado aparece na lista, e
 * editar, reagendar, enviar agora e excluir mudam essa lista. A entrega no
 * horário é do despachante, coberta pelos testes do chat-service.
 */
import { expect, test, type Page } from "@playwright/test";

import { createScenario, installMessagingMocks, makeMessage } from "./helpers/messagingApi";
import { openFormatting } from "./helpers/look";

interface MockScheduled {
  id: string;
  target_type: string;
  target_id: string;
  body_text: string;
  body_format: string;
  priority: string;
  send_at: string;
  status: string;
  failure_reason?: string;
}

const CHANNEL = "sched-channel";

function scheduled(overrides: Partial<MockScheduled> = {}): MockScheduled {
  return {
    id: "s-1",
    target_type: "channel",
    target_id: CHANNEL,
    body_text: "Lembrete da reunião de sexta",
    body_format: "v3",
    priority: "standard",
    send_at: new Date(Date.now() + 26 * 3600_000).toISOString(),
    status: "scheduled",
    ...overrides,
  };
}

async function openWithScheduled(page: Page, initial: MockScheduled[] = []) {
  const scenario = createScenario({
    kind: "channel",
    targetId: CHANNEL,
    targetName: "Projetos",
    messages: [makeMessage({ id: "m-1", body_text: "Bom dia, pessoal" })],
  });
  await installMessagingMocks(page, scenario);
  const state = {
    items: [...initial],
    created: [] as Record<string, string>[],
    sentNow: [] as string[],
  };
  const json = (status: number, data?: unknown) => ({
    status,
    contentType: "application/json",
    body: data === undefined ? "" : JSON.stringify({ data }),
  });
  await page.route(/\/api\/chat\/channels\/[^/]+\/scheduled-messages$/, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill(json(200, { scheduled_messages: state.items }));
      return;
    }
    const body = route.request().postDataJSON() as Record<string, string>;
    state.created.push(body);
    const item = scheduled({ id: `s-new-${state.created.length}`, ...body });
    state.items.push(item);
    await route.fulfill(json(201, item));
  });
  await page.route(/\/api\/chat\/scheduled-messages\/[^/]+(\/send)?$/, async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/")[4];
    const method = route.request().method();
    if (url.pathname.endsWith("/send")) {
      state.sentNow.push(id);
      state.items = state.items.filter((i) => i.id !== id);
      await route.fulfill(json(201, {}));
    } else if (method === "DELETE") {
      state.items = state.items.filter((i) => i.id !== id);
      await route.fulfill({ status: 204 });
    } else {
      const body = route.request().postDataJSON() as Record<string, string>;
      const updated = {
        ...state.items.find((i) => i.id === id)!,
        ...body,
        status: "scheduled",
        failure_reason: undefined,
      };
      state.items = state.items.map((i) => (i.id === id ? updated : i));
      await route.fulfill(json(200, updated));
    }
  });
  await page.goto(`/chat/channel/${CHANNEL}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  return state;
}

async function type(page: Page, text: string) {
  const input = page.getByTestId("chat-composer-input");
  await input.click();
  await input.pressSequentially(text);
}

/** Tomorrow at 09:00 on the browser's own clock, as the server receives it. */
function tomorrowNineIso(page: Page) {
  return page.evaluate(() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.toISOString().replace(/\.\d{3}Z$/, "Z");
  });
}

test("agenda pelo atalho: o compositor esvazia e a faixa diz quando sai", async ({ page }) => {
  const state = await openWithScheduled(page);
  const button = page.getByTestId("chat-schedule-btn");
  await expect(button).toBeDisabled();

  await type(page, "Relatório pronto");
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Agendar envio" });
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("schedule-preset-tomorrow").click();

  await expect(dialog).toHaveCount(0);
  await expect.poll(() => state.created.length).toBe(1);
  expect(state.created[0].body_text).toContain("Relatório pronto");
  expect(state.created[0].send_at).toBe(await tomorrowNineIso(page));
  await expect(page.getByTestId("chat-composer-input")).toHaveText("");
  await expect(page.getByTestId("scheduled-strip")).toHaveText(
    /Mensagem agendada para amanhã às 09:00\./,
  );
});

test("agenda num horário escolhido, e recusa um horário que já passou", async ({ page }) => {
  const state = await openWithScheduled(page);
  await type(page, "Feliz ano novo!");
  await page.getByTestId("chat-schedule-btn").click();
  const dialog = page.getByRole("dialog", { name: "Agendar envio" });

  const today = await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  await dialog.getByTestId("schedule-custom-date").fill(today);
  await dialog.getByTestId("schedule-custom-time").fill("00:00");
  await dialog.getByTestId("schedule-custom-confirm").click();
  await expect(dialog.getByRole("alert")).toHaveText(/pelo menos 1 minuto/);
  expect(state.created).toHaveLength(0);

  const year = new Date().getFullYear() + 1;
  await dialog.getByTestId("schedule-custom-date").fill(`${year}-01-01`);
  await dialog.getByTestId("schedule-custom-time").fill("00:05");
  await expect(dialog).toContainText(`Será enviada`);
  await dialog.getByTestId("schedule-custom-confirm").click();
  await expect.poll(() => state.created.length).toBe(1);
  await expect(page.getByTestId("scheduled-strip")).toContainText("00:05");
});

test("no painel: reagenda, edita, envia agora e exclui", async ({ page }) => {
  const state = await openWithScheduled(page, [
    scheduled({ id: "s-1", body_text: "Primeira" }),
    scheduled({
      id: "s-2",
      body_text: "Segunda",
      send_at: new Date(Date.now() + 50 * 3600_000).toISOString(),
    }),
    scheduled({
      id: "s-3",
      body_text: "Terceira",
      send_at: new Date(Date.now() + 80 * 3600_000).toISOString(),
    }),
  ]);
  await expect(page.getByTestId("scheduled-strip")).toContainText(
    "3 mensagens agendadas. A próxima sai",
  );
  await page.getByTestId("scheduled-strip-open").click();
  const panel = page.getByRole("dialog", { name: "Mensagens agendadas" });
  await expect(panel.getByRole("listitem")).toHaveCount(3);

  const first = panel.getByTestId("scheduled-item-s-1");
  await first.getByTestId("scheduled-reschedule").click();
  await first.getByTestId("schedule-preset-tomorrow").click();
  await expect(first).toContainText("Amanhã às 09:00");

  const second = panel.getByTestId("scheduled-item-s-2");
  await second.getByTestId("scheduled-edit").click();
  const editor = second.getByTestId("scheduled-edit-input-s-2");
  await editor.click();
  await editor.press("End");
  await editor.pressSequentially(" (atualizada)");
  await second.getByTestId("scheduled-edit-save").click();
  await expect(second).toContainText("Segunda (atualizada)");

  await panel.getByTestId("scheduled-item-s-3").getByTestId("scheduled-send-now").click();
  await expect(panel.getByTestId("scheduled-item-s-3")).toHaveCount(0);
  expect(state.sentNow).toEqual(["s-3"]);

  await first.getByTestId("scheduled-delete").click();
  await first.getByTestId("scheduled-delete-confirm").click();
  await expect(panel.getByRole("listitem")).toHaveCount(1);

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("scheduled-strip")).toHaveText(/Mensagem agendada para/);
});

test("uma mensagem que não pôde sair aparece como não enviada, com o motivo", async ({ page }) => {
  await openWithScheduled(page, [
    scheduled({
      id: "s-f",
      status: "failed",
      failure_reason: "blocked_link",
      send_at: new Date(Date.now() - 3600_000).toISOString(),
    }),
  ]);
  await expect(page.getByTestId("scheduled-strip")).toHaveText(
    /1 mensagem agendada não foi enviada\./,
  );
  await page.getByTestId("scheduled-strip-open").click();
  const item = page.getByTestId("scheduled-item-s-f");
  await expect(item).toContainText("link bloqueado por segurança");
  await expect(item.getByTestId("scheduled-send-now")).toHaveCount(0);
  await expect(item.getByTestId("scheduled-reschedule")).toBeVisible();
});

test.describe("no celular", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("agendar abre como folha de baixo, com alvos fáceis de tocar", async ({ page }) => {
    const state = await openWithScheduled(page);
    await type(page, "Bom dia");
    await (await openFormatting(page)).getByTestId("chat-schedule-btn").tap();
    const sheet = page.getByRole("dialog", { name: "Agendar envio" });
    await expect(sheet).toBeVisible();
    // Measured once the slide-up has settled.
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return [box?.width, Math.round((box?.y ?? 0) + (box?.height ?? 0))];
      })
      .toEqual([390, 844]);
    const preset = sheet.getByTestId("schedule-preset-tomorrow");
    expect((await preset.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await preset.tap();
    await expect.poll(() => state.created.length).toBe(1);
  });
});
