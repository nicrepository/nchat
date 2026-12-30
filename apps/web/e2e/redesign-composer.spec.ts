import { expect, test, type Page } from "@playwright/test";

import {
  OTHER_USER_ID,
  createScenario,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  sidebarResponseBody,
  uniqueId,
} from "./helpers/messagingApi";

/**
 * The composer with the redesign on (issue #1385). Each tool has its own suite
 * with the current look; this one holds what is new: the files shown before they
 * are sent, the last button of a phone, and the conversation staying at its end.
 */

/** A real picture, painted by the browser itself. */
async function picture(page: Page, type: string, width = 64, height = 40) {
  const base64 = await page.evaluate(
    ([mime, w, h]) => {
      const canvas = document.createElement("canvas");
      canvas.width = Number(w);
      canvas.height = Number(h);
      const paint = canvas.getContext("2d")!;
      paint.fillStyle = "rgb(200, 30, 60)";
      paint.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL(String(mime)).split(",")[1];
    },
    [type, width, height] as const,
  );
  return Buffer.from(base64, "base64");
}

const gif = Buffer.from("R0lGODlhAQABAPAAAMgePAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");

async function openChannel(page: Page, targetId: string) {
  const messages = Array.from({ length: 40 }, (_, index) =>
    makeMessage({
      id: `${targetId}-m${index}`,
      sender_id: OTHER_USER_ID,
      body_text: `mensagem ${index}`,
      created_at: new Date(Date.UTC(2026, 0, 5, 9, index * 6)).toISOString(),
    }),
  );
  const scenario = createScenario({ kind: "channel", targetId, targetName: "Redesenho", messages });
  await installMessagingMocks(page, scenario);
  const sidebar = JSON.parse(sidebarResponseBody(scenario));
  sidebar.data.workspace.max_message_attachments = 5;
  sidebar.data.workspace.max_message_attachment_bytes = 50 * 1024 * 1024;
  await page.route("**/api/chat/sidebar", (route) => route.fulfill({ json: sidebar }));
  await page.goto(`/chat/channel/${targetId}?visual=novo`);
  await expect(messageBubble(page, messages.at(-1)!.id)).toBeVisible();
  return messages;
}

const files = (page: Page) => page.getByTestId("chat-composer-upload-status");
const attach = (page: Page, chosen: { name: string; mimeType: string; buffer: Buffer }[]) =>
  page.getByTestId("chat-composer-file-input").setInputFiles(chosen);

test("a picture is seen before it is sent, whatever its format", async ({ page }, testInfo) => {
  await openChannel(page, uniqueId(testInfo, "preview"));
  await attach(page, [
    { name: "a.png", mimeType: "image/png", buffer: await picture(page, "image/png") },
    {
      name: "b.jpg",
      mimeType: "image/jpeg",
      buffer: await picture(page, "image/jpeg", 6000, 4000),
    },
    { name: "c.webp", mimeType: "image/webp", buffer: await picture(page, "image/webp") },
    { name: "d.gif", mimeType: "image/gif", buffer: gif },
    { name: "e.png", mimeType: "image/png", buffer: Buffer.from("<script>1</script>") },
  ]);
  for (const name of ["a.png", "b.jpg", "c.webp", "d.gif"]) {
    const canvas = files(page)
      .getByRole("listitem")
      .filter({ hasText: name })
      .getByTestId("composer-file-image");
    await expect(canvas).toBeVisible();
    const drawn = await canvas.evaluate((node: HTMLCanvasElement) => ({
      width: node.width,
      height: node.height,
      red: node.getContext("2d")!.getImageData(1, 1, 1, 1).data[0],
    }));
    expect(drawn.red).toBeGreaterThan(150);
    // Only the thumbnail is kept, however large the picture was.
    expect(Math.max(drawn.width, drawn.height)).toBeLessThanOrEqual(320);
  }
  const lying = files(page).getByRole("listitem").filter({ hasText: "e.png" });
  await expect(lying).toBeVisible();
  await expect(lying.getByTestId("composer-file-image")).toBeHidden();
  // The server's limit is reached: nothing else is offered.
  await expect(files(page).getByRole("button", { name: "Adicionar" })).toHaveCount(0);
});

test("the first page of a document is seen before it is sent", async ({ page }, testInfo) => {
  const channel = uniqueId(testInfo, "page");
  await openChannel(page, channel);
  const page1 = await picture(page, "image/jpeg", 300, 420);
  const pdf = (status: string, previewStatus: string) => ({
    data: {
      id: "doc-1",
      filename: "relatorio-de-vendas.pdf",
      contentType: "application/pdf",
      size: 2048,
      status,
      previewStatus,
    },
  });
  const answers = [pdf("clean", "pending"), pdf("clean", "ready")];
  let asked = 0;
  await page.route(`**/api/files/channels/${channel}/attachments`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: pdf("pending_scan", "pending") })
      : route.fallback(),
  );
  await page.route("**/api/files/attachments/doc-1", (route) => {
    if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
    return route.fulfill({ json: answers[Math.min(asked++, 1)] });
  });
  await page.route("**/api/files/attachments/doc-1/preview", (route) =>
    route.fulfill({ contentType: "image/jpeg", body: page1 }),
  );

  await attach(page, [
    {
      name: "relatorio-de-vendas.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.7"),
    },
  ]);
  // Nobody waits for the page to send.
  await expect(files(page).getByText("Pronto para enviar")).toBeVisible();
  await expect(page.getByRole("button", { name: "Enviar mensagem" })).toBeEnabled();
  const shown = files(page).getByTestId("composer-file-page");
  await expect(shown).toBeVisible();
  await expect.poll(() => shown.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(300);
  expect(asked).toBe(2);
  await page.getByTestId("chat-composer-remove-attachment").click();
  await expect(files(page)).toHaveCount(0);
});

test("a file that fails is tried again or removed, and Enviar waits for it", async ({
  page,
}, testInfo) => {
  const targetId = uniqueId(testInfo, "retry");
  await openChannel(page, targetId);
  let calls = 0;
  await page.route(`**/api/files/channels/${targetId}/attachments`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    calls += 1;
    return calls === 1 ? route.fulfill({ status: 503, json: {} }) : route.fallback();
  });
  await attach(page, [{ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.from("a") }]);
  await expect(files(page)).toContainText("1 com erro");
  await expect(page.getByTestId("chat-send-btn")).toBeDisabled();
  await files(page).getByRole("button", { name: "Tentar novamente" }).click();
  await expect(files(page)).toContainText("Pronto para enviar");
  await expect(page.getByTestId("chat-send-btn")).toBeEnabled();
  await files(page).getByRole("button", { name: "Remover anexo" }).click();
  await expect(files(page)).toHaveCount(0);
  await expect(page.getByTestId("chat-send-btn")).toBeDisabled();
});

test("the last message stays in sight while the composer grows", async ({ page }, testInfo) => {
  const messages = await openChannel(page, uniqueId(testInfo, "tail"));
  const last = messageBubble(page, messages.at(-1)!.id);
  const list = page.locator(".chat-msg-area__list");
  const gap = () =>
    list.evaluate((node) => Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
  await expect.poll(gap).toBe(0);
  await attach(page, [{ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.from("a") }]);
  await expect(files(page)).toContainText("Pronto para enviar");
  await expect.poll(gap).toBe(0);
  await page.getByTestId("chat-composer-input").click();
  for (let line = 0; line < 5; line += 1) await page.keyboard.press("Shift+Enter");
  await expect.poll(gap).toBe(0);
  await expect(last).toBeInViewport();
});

test("reading further up, a growing composer moves nothing", async ({ page }, testInfo) => {
  await openChannel(page, uniqueId(testInfo, "history"));
  const list = page.locator(".chat-msg-area__list");
  await list.hover();
  await page.mouse.wheel(0, -900);
  const top = () => list.evaluate((node) => Math.round(node.scrollTop));
  await expect(page.getByRole("button", { name: /Ir para o final|mensagens/ })).toBeVisible();
  const before = await top();
  await attach(page, [{ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.from("a") }]);
  await expect(files(page)).toContainText("Pronto para enviar");
  expect(await top()).toBe(before);
});

test("the priority says what it does, and stays above the text once applied", async ({
  page,
}, testInfo) => {
  await openChannel(page, uniqueId(testInfo, "priority"));
  await page.getByTestId("toolbar-priority-btn").click();
  const dialog = page.getByRole("dialog", { name: "Prioridade da mensagem" });
  await expect(dialog.getByText("Pode pedir confirmação")).toBeVisible();
  await dialog.getByRole("radio", { name: "Urgente" }).check();
  await dialog.getByRole("checkbox", { name: "Solicitar confirmação" }).check();
  await dialog.getByRole("button", { name: "Aplicar" }).click();
  await expect(page.getByTestId("composer-priority-summary")).toContainText("Urgente");
  await expect(page.getByTestId("composer-priority-summary")).toContainText(
    "Confirmação solicitada",
  );
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test("the last button records, and sends once there is a text", async ({ page }, testInfo) => {
    await openChannel(page, uniqueId(testInfo, "phone"));
    const send = page.getByTestId("chat-send-btn");
    const record = page.getByRole("button", { name: "Gravar mensagem de voz" });
    await expect(record).toBeVisible();
    await expect(send).toHaveCount(0);
    await page.getByTestId("chat-composer-input").fill("oi");
    await expect(send).toBeEnabled();
    await expect(record).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
