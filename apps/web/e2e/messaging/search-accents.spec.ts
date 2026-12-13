/**
 * Search ignores accents and case, and finds recent messages first (issue
 * #1303).
 *
 * The server decides what matches and in which order (proven against
 * PostgreSQL in search-service); here the search API is mocked with what it now
 * answers — newest first — and the journey proves the page keeps that order in
 * "Tudo" and in "Mensagens", sends the query exactly as typed, and marks the
 * match whatever accents and case the person used.
 */
import { expect, test, type Page } from "@playwright/test";

import { createScenario, installMessagingMocks, makeMessage } from "../helpers/messagingApi";

const channelId = "13030000-0000-4000-8000-000000000001";

function message(id: string, body: string, createdAt: string) {
  return {
    id,
    conversation_kind: "channel",
    conversation_id: channelId,
    conversation_type: "public",
    conversation_name: "geral",
    sender_id: "e2e-teammate",
    sender_display_name: "Ana Souza",
    body_text: body,
    created_at: createdAt,
    score: 0.1,
  };
}

const RECENT = message(
  "13030000-0000-4000-8000-0000000000a1",
  "Falei com o João agora há pouco",
  "2026-11-12T15:40:00Z",
);
const OLDER = message(
  "13030000-0000-4000-8000-0000000000a2",
  "o joao revisou a pauta",
  "2026-11-02T10:00:00Z",
);

async function openSearch(page: Page) {
  const queries: string[] = [];
  const scenario = createScenario({
    kind: "channel",
    targetId: channelId,
    targetName: "geral",
    messages: [makeMessage({ id: "seed", body_text: "olá" })],
  });
  await installMessagingMocks(page, scenario);
  await page.route("**/api/search/**", async (route) => {
    const category = new URL(route.request().url()).pathname.split("/").pop();
    const body = route.request().postDataJSON() as { q: string };
    queries.push(body.q);
    const data = category === "messages" ? [RECENT, OLDER] : [];
    await route.fulfill({
      json: { data: { data, pagination: { limit: 20, next_cursor: null, has_more: false } } },
    });
  });
  await page.goto(`/chat/channel/${channelId}`);
  await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  await page.getByRole("button", { name: "Buscar no NChat" }).click();
  return queries;
}

const field = (page: Page) =>
  page.getByRole("searchbox", { name: "Buscar mensagens, pessoas, canais, grupos e arquivos" });

test.describe("busca sem acento e sem caixa (#1303)", () => {
  for (const typed of ["joao", "JOÃO", "JoAo"]) {
    test(`"${typed}" marca João e Joao, com a mais recente primeiro`, async ({ page }) => {
      const queries = await openSearch(page);
      await field(page).fill(typed);

      const results = page.locator("mark.search-hl");
      await expect(results).toHaveText(["João", "joao"]);
      expect(queries.every((q) => q === typed)).toBe(true);

      await page.getByRole("tab", { name: "Mensagens" }).click();
      const panel = page.getByRole("tabpanel");
      await expect(panel.locator("mark.search-hl")).toHaveText(["João", "joao"]);
    });
  }
});
