import { expect, test } from "@playwright/test";

import { captureBrowserErrors, expectNoUnexpectedBrowserErrors } from "../helpers/browserErrors";
import {
  createScenario,
  emitMessageCreated,
  installMessagingMocks,
  makeMessage,
  messageBubble,
  uniqueId,
} from "../helpers/messagingApi";

test.describe("Webhooks Markdown e Rich Messages (#1322)", () => {
  test("renderiza Markdown completo e cards ricos em tempo real e após reload (desktop e mobile)", async ({
    page,
  }, testInfo) => {
    captureBrowserErrors(page);
    const channelId = uniqueId(testInfo, "wh-rich");
    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Deploys",
      messages: [makeMessage({ id: `${channelId}-m0`, body_text: "Canal de deploys ativo" })],
    });

    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${channelId}`);
    await expect(messageBubble(page, `${channelId}-m0`)).toBeVisible();

    const msgId = `${channelId}-wh-rich`;
    const markdownBody = [
      "## Pipeline v2.4.0",
      "",
      "Status: *staging* ~~pendente~~ — veja [o relatório](https://ci.example.com/runs/42)",
      "",
      "---",
      "",
      "> Aprovado por **QA Automatizado**",
      "",
      "- [x] Testes unitários",
      "- [ ] Promoção para produção",
      "  - Smoke check pós-deploy",
      "",
      "| Etapa | Duração |",
      "| --- | --- |",
      "| Build | 1m 40s |",
    ].join("\n");

    await emitMessageCreated(page, scenario, {
      kind: "channel",
      targetId: channelId,
      message: makeMessage({
        id: msgId,
        sender_id: "wh-ci-1",
        sender_display_name: "CI Bot",
        is_integration: true,
        body_format: "v2",
        body_text: markdownBody,
        webhook_attachments: [
          {
            type: "card",
            title: "Deploy concluído",
            severity: "success",
            description: "Imagem publicada com [changelog](https://ci.example.com/changelog)",
            fields: [
              { label: "Ambiente", value: "production" },
              { label: "Commit", value: "`a1b2c3d`" },
            ],
            actions: [
              { type: "link", label: "Abrir pipeline", url: "https://ci.example.com/runs/42" },
            ],
            footer: "CI/CD Integrado",
          },
        ],
      }),
    });

    const assertRichRendered = async () => {
      const bubble = messageBubble(page, msgId);
      await expect(bubble).toBeVisible();
      await expect(bubble.getByTestId("chat-msg-integration-badge")).toHaveText("Integração");
      await expect(bubble.locator(".rtr-heading--h2")).toHaveText("Pipeline v2.4.0");
      await expect(bubble.locator("em")).toHaveText("staging");
      await expect(bubble.locator("del.rtr-strike")).toHaveText("pendente");
      await expect(bubble.locator("hr.rtr-hr")).toHaveCount(1);
      await expect(bubble.locator("blockquote.rtr-blockquote")).toContainText("QA Automatizado");
      await expect(bubble.locator("input.rtr-checkbox")).toHaveCount(2);
      await expect(bubble.locator("table.rtr-table td").first()).toHaveText("Build");
      await expect(bubble.getByRole("link", { name: "o relatório" })).toHaveAttribute(
        "href",
        "https://ci.example.com/runs/42",
      );

      const card = bubble.getByTestId("webhook-card");
      await expect(card).toHaveAttribute("data-severity", "success");
      await expect(card).toContainText("Deploy concluído");
      await expect(card).toContainText("production");
      await expect(card).toContainText("CI/CD Integrado");
      await expect(card.getByRole("link", { name: /Abrir pipeline/ })).toHaveAttribute(
        "href",
        "https://ci.example.com/runs/42",
      );
    };

    await assertRichRendered();

    // Reload consistency (HTTP history vs WebSocket realtime).
    await page.reload();
    await assertRichRendered();

    // Mobile viewport responsiveness check (no horizontal overflow outside table wrapper).
    await page.setViewportSize({ width: 390, height: 844 });
    await assertRichRendered();
    const cardBox = await messageBubble(page, msgId).getByTestId("webhook-card").boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.width).toBeLessThanOrEqual(390);

    expectNoUnexpectedBrowserErrors(page);
  });
});
