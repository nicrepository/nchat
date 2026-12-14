/**
 * Image previews survive a busy file-service (issue #1305).
 *
 * file-service answered 503 when its original-verification slots were busy,
 * and the timeline treated that one answer as final: the image stayed a file
 * icon until the row was remounted. The server no longer refuses there; this
 * journey proves the page also recovers from a transient answer on its own, and
 * that a definitive one (404) still draws the icon without asking again.
 */
import { expect, test, type Page } from "@playwright/test";

import { createScenario, installMessagingMocks, makeMessage } from "../helpers/messagingApi";

// A 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function openImage(page: Page, attachmentId: string, answers: number[]) {
  const channelId = `13050000-0000-4000-8000-${attachmentId.slice(-12)}`;
  const scenario = createScenario({
    kind: "channel",
    targetId: channelId,
    targetName: "geral",
    messages: [
      makeMessage({
        id: `${attachmentId}-message`,
        body_text: "segue o print",
        attachments: [
          {
            id: attachmentId,
            filename: "Screenshot.jpg",
            content_type: "image/jpeg",
            size: PNG.length,
            status: "clean",
            preview_status: "ready",
          },
        ],
      }),
    ],
  });
  await installMessagingMocks(page, scenario);
  const requests: number[] = [];
  await page.route(`**/api/files/attachments/${attachmentId}/preview`, async (route) => {
    const status = answers[requests.length] ?? 200;
    requests.push(status);
    if (status === 200) {
      await route.fulfill({ status, contentType: "image/png", body: PNG });
      return;
    }
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "busy", message: "private" } }),
    });
  });
  await page.goto(`/chat/channel/${channelId}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  return requests;
}

test.describe("pré-visualização de imagem (#1305)", () => {
  test("uma resposta 503 passageira não deixa o ícone no lugar da imagem", async ({ page }) => {
    const attachmentId = "13050000-0000-4000-8000-0000000000a1";
    const requests = await openImage(page, attachmentId, [503]);

    const image = page.getByRole("button", { name: "Ampliar Screenshot.jpg" }).locator("img");
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
      .toBeGreaterThan(0);
    expect(requests).toEqual([503, 200]);
  });

  test("uma resposta definitiva (404) mostra o ícone sem pedir de novo", async ({ page }) => {
    const attachmentId = "13050000-0000-4000-8000-0000000000a2";
    const requests = await openImage(page, attachmentId, [404]);

    const card = page.getByTestId(`chat-message-attachment-${attachmentId}`);
    await expect(card.locator(".chat-msg-area__attachment-icon")).toBeVisible();
    await expect(page.getByRole("button", { name: "Ampliar Screenshot.jpg" })).toHaveCount(0);
    // Longer than the first retry would wait: nothing more is asked.
    await page.waitForTimeout(1_500);
    expect(requests).toEqual([404]);
  });
});
