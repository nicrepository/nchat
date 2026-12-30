import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  allowsServiceUnavailable,
  captureBrowserErrors,
  expectNoUnexpectedBrowserErrors,
} from "../helpers/browserErrors";
import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  GROUP_DM_NAME,
  OTHER_CHANNEL_NAME,
  createScenario,
  expectComposerConsumedTheSend,
  fillComposer,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  sidebarResponseBody,
  uniqueId,
  type MessagingScenario,
  type RawMessageAttachment,
} from "../helpers/messagingApi";
import { redesign } from "../helpers/look";

type Surface = {
  kind: "dm" | "channel";
  conversationType?: "group";
  targetName: string;
  uploadUrlPart: (id: string) => string;
  postUrl: (id: string) => string;
  row: (page: Page, targetName: string) => Locator;
  otherRow: (page: Page) => Locator;
  posts: (scenario: MessagingScenario) => Array<{ body_text?: string; attachment_ids?: string[] }>;
};

const surfaces: Record<"canal" | "dm" | "grupo", Surface> = {
  canal: {
    kind: "channel",
    targetName: "Canal Anexo #1100",
    uploadUrlPart: (id) => `/api/files/channels/${id}/attachments`,
    postUrl: (id) => `/api/chat/channels/${id}/messages`,
    row: (page, name) => page.getByRole("option", { name: `Canal ${name}` }),
    otherRow: (page) => page.getByRole("option", { name: new RegExp(GROUP_DM_NAME) }),
    posts: (scenario) => scenario.requests.channelPosts,
  },
  dm: {
    kind: "dm",
    targetName: "DM Anexo #1100",
    uploadUrlPart: (id) => `/api/files/dm/${id}/attachments`,
    postUrl: (id) => `/api/chat/dm/${id}/messages`,
    row: (page, name) => page.getByRole("option", { name: `Mensagem direta com ${name}` }),
    otherRow: (page) => page.getByRole("option", { name: new RegExp(OTHER_CHANNEL_NAME) }),
    posts: (scenario) => scenario.requests.dmPosts,
  },
  grupo: {
    kind: "dm",
    conversationType: "group",
    targetName: "Grupo Anexo #1100",
    uploadUrlPart: (id) => `/api/files/dm/${id}/attachments`,
    postUrl: (id) => `/api/chat/dm/${id}/messages`,
    row: (page, name) => page.getByRole("option", { name: `Grupo ${name}` }),
    otherRow: (page) => page.getByRole("option", { name: new RegExp(OTHER_CHANNEL_NAME) }),
    posts: (scenario) => scenario.requests.dmPosts,
  },
};

function heldGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeUploadedAttachment(id: string, filename: string): RawMessageAttachment {
  return {
    id,
    filename,
    content_type: "application/pdf",
    size: 24,
    status: "pending_scan",
    preview_status: "pending",
  };
}

async function pickFileViaClipButton(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByTestId("chat-composer-attach-btn").click();
  const chooser = await chooserPromise;
  await chooser.setFiles(file);
}

for (const [label, surface] of Object.entries(surfaces)) {
  test.describe(`primeiro envio texto + anexo (${label})`, () => {
    test("texto -> clipe -> arquivo -> upload -> Enviar publica mensagem completa sem perder texto", async ({
      page,
    }, testInfo) => {
      captureBrowserErrors(page);
      const targetId = uniqueId(testInfo, `att-${label}`);
      const scenario = createScenario({
        kind: surface.kind,
        conversationType: surface.conversationType,
        targetId,
        targetName: surface.targetName,
        messages: [],
      });
      await installMessagingMocks(page, scenario);

      const uploadGate = heldGate();
      const postGate = heldGate();
      const uploadedAttachments = new Map<string, RawMessageAttachment>();
      let uploadCount = 0;

      await page.route(`**${surface.uploadUrlPart(targetId)}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        uploadCount += 1;
        await uploadGate.promise;
        const att = makeUploadedAttachment(`e2e-att-${uploadCount}`, "relatorio.pdf");
        uploadedAttachments.set(att.id, att);
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            data: { ...att, contentType: att.content_type, previewStatus: att.preview_status },
          }),
        });
      });

      const recordedPosts: Array<{
        body_text?: string;
        attachment_ids?: string[];
        idempotencyKey: string | null;
      }> = [];
      await page.route(`**${surface.postUrl(targetId)}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = (await route.request().postDataJSON()) as {
          body_text?: string;
          attachment_ids?: string[];
        };
        recordedPosts.push({
          body_text: body.body_text,
          attachment_ids: body.attachment_ids,
          idempotencyKey: await route.request().headerValue("idempotency-key"),
        });
        await postGate.promise;
        const attachments = (body.attachment_ids ?? [])
          .map((id) => uploadedAttachments.get(id))
          .filter((att): att is RawMessageAttachment => Boolean(att));
        const created = makeMessage({
          id: `${targetId}-msg-${recordedPosts.length}`,
          sender_id: CURRENT_USER_ID,
          sender_display_name: CURRENT_USER_NAME,
          body_text: body.body_text ?? "",
          body_format:
            surface.kind === "channel" || surface.conversationType === "group" ? "v3" : "v2",
          attachments,
        });
        scenario.messagesByTarget.get(`${surface.kind}:${targetId}`)?.push(created);
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ data: created }),
        });
      });

      try {
        await page.goto(`/chat/${surface.kind}/${targetId}`);
        const editor = page.getByTestId("chat-composer-input");
        const sendBtn = page.getByTestId("chat-send-btn");
        const expectedText = `Primeiro envio completo ${label}`;

        await fillComposer(page, expectedText);
        await expect(sendBtn).toBeEnabled();

        // Trigger the exact file picker button flow with upload paused
        await pickFileViaClipButton(page, {
          name: "relatorio.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.from("%PDF-1.4 sample payload"),
        });

        await expect(page.getByTestId("chat-composer-upload-status")).toBeVisible();
        await expect(sendBtn).toBeDisabled();
        await expect(editor).toHaveText(expectedText);

        uploadGate.release();
        await expect(page.getByTestId("chat-composer-pending-attachment")).toContainText(
          "Pronto para enviar",
        );
        await expect(sendBtn).toBeEnabled();
        await expect(editor).toHaveText(expectedText);

        await sendBtn.click();
        await expect.poll(() => recordedPosts.length).toBe(1);
        // Must NOT clear text before server confirms persistence
        await expect(editor).toHaveText(expectedText);

        postGate.release();

        await expectComposerConsumedTheSend(page);
        await expect(page.getByTestId("chat-composer-pending-attachment")).toHaveCount(0);
        await expect(sendBtn).toBeDisabled();

        expect(uploadCount).toBe(1);
        expect(recordedPosts[0]).toMatchObject({
          body_text: expectedText,
          attachment_ids: ["e2e-att-1"],
        });

        const bubble = messageBubble(page, `${targetId}-msg-1`);
        await expect(bubble).toContainText(expectedText);
        await expect(bubble).toContainText("relatorio.pdf");
      } finally {
        uploadGate.release();
        postGate.release();
      }

      expectNoUnexpectedBrowserErrors(page);
    });

    test("falha no primeiro POST preserva texto e anexo para retry idempotente sem reupload", async ({
      page,
    }, testInfo) => {
      captureBrowserErrors(page, [allowsServiceUnavailable(surface.postUrl(testInfo.testId))]);
      const targetId = uniqueId(testInfo, `retry-${label}`);
      const scenario = createScenario({
        kind: surface.kind,
        conversationType: surface.conversationType,
        targetId,
        targetName: surface.targetName,
        messages: [],
      });
      await installMessagingMocks(page, scenario);

      const postAttempts: Array<{
        body_text?: string;
        attachment_ids?: string[];
        idempotencyKey: string | null;
      }> = [];
      let uploadCount = 0;

      await page.route(`**${surface.uploadUrlPart(targetId)}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        uploadCount += 1;
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              id: `e2e-retry-att-${uploadCount}`,
              filename: "comprovante.pdf",
              contentType: "application/pdf",
              size: 16,
              status: "pending_scan",
              previewStatus: "pending",
            },
          }),
        });
      });

      await page.route(`**${surface.postUrl(targetId)}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = (await route.request().postDataJSON()) as {
          body_text?: string;
          attachment_ids?: string[];
        };
        postAttempts.push({
          body_text: body.body_text,
          attachment_ids: body.attachment_ids,
          idempotencyKey: await route.request().headerValue("idempotency-key"),
        });
        if (postAttempts.length === 1) {
          // Return malformed 200 without message id to verify invalid confirmation is never treated as sent
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ data: {} }),
          });
          return;
        }
        const created = makeMessage({
          id: `${targetId}-retry-msg`,
          sender_id: CURRENT_USER_ID,
          sender_display_name: CURRENT_USER_NAME,
          body_text: body.body_text ?? "",
          body_format:
            surface.kind === "channel" || surface.conversationType === "group" ? "v3" : "v2",
          attachments: [makeUploadedAttachment("e2e-retry-att-1", "comprovante.pdf")],
        });
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ data: created }),
        });
      });

      await page.goto(`/chat/${surface.kind}/${targetId}`);
      const editor = page.getByTestId("chat-composer-input");
      const sendBtn = page.getByTestId("chat-send-btn");
      const expectedText = `Retry seguro sem perder texto ${label}`;

      await fillComposer(page, expectedText);
      await pickFileViaClipButton(page, {
        name: "comprovante.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4 retry"),
      });
      await expect(page.getByTestId("chat-composer-pending-attachment")).toContainText(
        "Pronto para enviar",
      );

      // First attempt returns invalid confirmation
      await sendBtn.click();
      await expect.poll(() => postAttempts.length).toBe(1);
      let retry = sendBtn;
      if (redesign) {
        // Issue #1397: it waits in the conversation, whole, and is sent again from there.
        const failed = page.getByTestId("failed-message");
        await expect(failed).toContainText(expectedText);
        await expect(failed).toContainText("comprovante.pdf");
        retry = failed.getByRole("button", { name: "Tentar novamente" });
      } else {
        await expect(
          page.getByText("Não foi possível confirmar o envio da mensagem. Tente novamente."),
        ).toBeVisible();
        await expect(editor).toHaveText(expectedText);
        await expect(page.getByTestId("chat-composer-pending-attachment")).toContainText(
          "comprovante.pdf",
        );
      }
      await expect(retry).toBeEnabled();

      // Retry without retyping or re-attaching
      await retry.click();
      await expect.poll(() => postAttempts.length).toBe(2);
      expect(uploadCount).toBe(1);
      expect(postAttempts[1].idempotencyKey).toBeTruthy();
      expect(postAttempts[1].idempotencyKey).toBe(postAttempts[0].idempotencyKey);
      expect(postAttempts[1]).toMatchObject({
        body_text: expectedText,
        attachment_ids: ["e2e-retry-att-1"],
      });

      await expectComposerConsumedTheSend(page);
      const bubble = messageBubble(page, `${targetId}-retry-msg`);
      await expect(bubble).toContainText(expectedText);
      await expect(bubble).toContainText("comprovante.pdf");
      expectNoUnexpectedBrowserErrors(page);
    });
  });
}

test("edição durante upload lento, múltiplos anexos e troca de conversa preservam e publicam envio", async ({
  page,
}, testInfo) => {
  captureBrowserErrors(page);
  const targetId = uniqueId(testInfo, "multi-upload");
  const scenario = createScenario({
    kind: "channel",
    targetId,
    targetName: "Canal Multi Upload",
    messages: [],
  });
  await installMessagingMocks(page, scenario);

  const sidebar = JSON.parse(sidebarResponseBody(scenario));
  sidebar.data.workspace.max_message_attachments = 2;
  sidebar.data.workspace.max_message_attachment_bytes = 1024 * 1024;
  await page.route("**/api/chat/sidebar", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sidebar) }),
  );

  const uploadGate = heldGate();
  let uploadCount = 0;
  await page.route(`**/api/files/channels/${targetId}/attachments`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    uploadCount += 1;
    const seq = uploadCount;
    await uploadGate.promise;
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          id: `multi-att-${seq}`,
          filename: `doc-${seq}.pdf`,
          contentType: "application/pdf",
          size: 32,
          status: "pending_scan",
          previewStatus: "pending",
        },
      }),
    });
  });

  try {
    await page.goto(`/chat/channel/${targetId}`);
    const editor = page.getByTestId("chat-composer-input");
    await fillComposer(page, "Rascunho inicial");

    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByTestId("chat-composer-attach-btn").click();
    const chooser = await chooserPromise;
    await chooser.setFiles([
      { name: "doc-1.pdf", mimeType: "application/pdf", buffer: Buffer.from("1") },
      { name: "doc-2.pdf", mimeType: "application/pdf", buffer: Buffer.from("2") },
    ]);

    // Edit text while upload is running (appends to existing paragraph in composer)
    await editor.pressSequentially(" — editado");
    uploadGate.release();
    await expect(page.getByTestId("chat-composer-pending-attachment")).toHaveCount(2);

    // Switch conversation and return
    await surfaces.canal.otherRow(page).click();
    await expect(editor).toHaveText("");
    await surfaces.canal.row(page, "Canal Multi Upload").click();
    await expect(editor).toHaveText("Rascunho inicial — editado");
    await expect(page.getByTestId("chat-composer-pending-attachment")).toHaveCount(2);

    await page.getByTestId("chat-send-btn").click();
    await expect.poll(() => scenario.requests.channelPosts.length).toBe(1);
    expect(scenario.requests.channelPosts[0]).toMatchObject({
      body_text: "Rascunho inicial — editado",
      attachment_ids: ["multi-att-1", "multi-att-2"],
    });
    await expectComposerConsumedTheSend(page);
    expectNoUnexpectedBrowserErrors(page);
  } finally {
    uploadGate.release();
  }
});
