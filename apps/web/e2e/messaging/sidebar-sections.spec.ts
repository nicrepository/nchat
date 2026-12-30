import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  CURRENT_USER_ID,
  CURRENT_USER_NAME,
  GROUP_DM_ID,
  GROUP_DM_NAME,
  OTHER_CHANNEL_ID,
  OTHER_CHANNEL_NAME,
  OTHER_USER_ID,
  OTHER_USER_NAME,
  createScenario,
  emitMessageCreated,
  installMessagingMocks,
  makeMessage,
  messagesFor,
  uniqueId,
  type MessagingScenario,
} from "../helpers/messagingApi";
import { openConversationList, redesign } from "../helpers/look";

/**
 * ISSUE #396 — Canais, Mensagens Diretas and Grupos are three distinct product
 * categories. The fixture always carries one of each, so these tests assert
 * placement rather than the incidental order of a single list.
 */

/** Each section is a landmark named by its own heading. */
function section(page: Page, name: string) {
  return page.getByRole("region", { name });
}

function optionsIn(page: Page, name: string) {
  return section(page, name).getByRole("link");
}

async function openChatWithAllThreeCategories(
  page: Page,
  testInfo: Parameters<typeof uniqueId>[0],
) {
  const targetId = uniqueId(testInfo, "dm");
  const scenario = createScenario({
    kind: "dm",
    targetId,
    targetName: OTHER_USER_NAME,
    messages: [makeMessage({ id: `${targetId}-msg`, body_text: "olá" })],
  });
  await installMessagingMocks(page, scenario);
  await page.goto(`/chat/dm/${targetId}`);
  await expect(page.getByRole("heading", { name: "Canais" })).toBeVisible();
  return { scenario, targetId };
}

test.describe("sidebar — seções de conversas", () => {
  test("apresenta as três seções como cabeçalhos", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    for (const name of ["Canais", "Mensagens diretas", "Grupos"]) {
      await expect(page.getByRole("heading", { name })).toBeVisible();
      await expect(section(page, name)).toBeVisible();
    }
  });

  test("posiciona canal, DM 1:1 e grupo cada um em sua própria seção", async ({
    page,
  }, testInfo) => {
    const { targetId } = await openChatWithAllThreeCategories(page, testInfo);

    await expect(optionsIn(page, "Canais")).toHaveText([new RegExp(OTHER_CHANNEL_NAME)]);
    await expect(optionsIn(page, "Mensagens diretas")).toHaveText([new RegExp(OTHER_USER_NAME)]);
    await expect(optionsIn(page, "Grupos")).toHaveText([new RegExp(GROUP_DM_NAME)]);

    // Exclusividade: nenhum item aparece em duas seções, nem duplicado.
    await expect(
      page.getByRole("link", { name: /^(Canal|Grupo|Mensagem direta com) / }),
    ).toHaveCount(3);
    await expect(
      page.getByRole("link", { name: `Mensagem direta com ${OTHER_USER_NAME}` }),
    ).toHaveCount(1);
    await expect(page.getByRole("link", { name: `Grupo ${GROUP_DM_NAME}` })).toHaveCount(1);
    await expect(
      section(page, "Grupos").getByRole("link", { name: /Mensagem direta/ }),
    ).toHaveCount(0);
    await expect(
      section(page, "Mensagens diretas").getByRole("link", { name: /^Grupo / }),
    ).toHaveCount(0);
    await expect(
      section(page, "Canais").getByRole("link", { name: /Grupo|Mensagem direta/ }),
    ).toHaveCount(0);

    // A conversa aberta segue selecionada em sua própria seção.
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));
  });

  test("navega de um grupo para um canal preservando a seleção", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    const group = page.getByRole("link", { name: `Grupo ${GROUP_DM_NAME}` });
    await group.click();
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${GROUP_DM_ID}$`));
    await expect(group).toHaveAttribute("aria-current", "true");
    // O grupo permanece na seção Grupos depois de selecionado.
    await expect(optionsIn(page, "Grupos")).toHaveCount(1);
    await expect(section(page, "Mensagens diretas").locator('a[aria-current="true"]')).toHaveCount(
      0,
    );

    const channel = optionsIn(page, "Canais").first();
    await channel.click();
    await expect(page).toHaveURL(/\/chat\/channel\//);
    await expect(channel).toHaveAttribute("aria-current", "true");
    await expect(group).toHaveAttribute("aria-current", "false");
  });
});

/**
 * ISSUE #414 — each section is ordered by its own most recent activity. The
 * fixture below gives every section two rows and states, per row, when it was
 * last written in, so what is asserted is the order the app computed and not
 * the order the payload happened to arrive in.
 */
test.describe("sidebar — ordenação por atividade", () => {
  const SECOND_GROUP_ID = "e2e-dm-group-2";
  const SECOND_GROUP_NAME = "E2E Grupo Antigo";
  const SECOND_DM_ID = "e2e-dm-other-2";
  const SECOND_DM_NAME = "E2E Participante Dois";

  async function openOrderedSidebar(page: Page, testInfo: Parameters<typeof uniqueId>[0]) {
    const primaryChannelId = uniqueId(testInfo, "channel");
    const scenario = createScenario({
      kind: "channel",
      targetId: primaryChannelId,
      targetName: "Canal Recente",
      messages: [makeMessage({ id: `${primaryChannelId}-msg`, body_text: "olá" })],
    });

    // The primary channel is the *less* recently active of the two, so a sidebar
    // that simply kept payload order would fail every assertion below.
    const activity: Record<string, string | null> = {
      [primaryChannelId]: "2026-07-20T10:00:00Z",
      [OTHER_CHANNEL_ID]: "2026-07-28T10:00:00Z",
      "e2e-dm-other": "2026-07-21T10:00:00Z",
      [SECOND_DM_ID]: "2026-07-27T10:00:00Z",
      [GROUP_DM_ID]: "2026-07-22T10:00:00Z",
      [SECOND_GROUP_ID]: "2026-07-26T10:00:00Z",
    };

    scenario.sidebarDMs.push(
      {
        id: SECOND_DM_ID,
        type: "direct",
        name: SECOND_DM_NAME,
        unread_count: 0,
        counterpart: { user_id: `${OTHER_USER_ID}-2`, display_name: SECOND_DM_NAME },
      },
      { id: SECOND_GROUP_ID, type: "group", name: SECOND_GROUP_NAME, unread_count: 0 },
    );
    for (const item of [...scenario.sidebarChannels, ...scenario.sidebarDMs]) {
      item.created_at = "2026-01-01T00:00:00Z";
      item.last_message_at = activity[item.id] ?? null;
    }

    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${primaryChannelId}`);
    await expect(page.getByRole("heading", { name: "Canais" })).toBeVisible();
    return { scenario, primaryChannelId };
  }

  const names = (page: Page, sectionName: string) => section(page, sectionName).getByRole("link");

  test("ordena cada seção pela atividade mais recente, de forma independente", async ({
    page,
  }, testInfo) => {
    const { primaryChannelId } = await openOrderedSidebar(page, testInfo);

    await expect(names(page, "Canais")).toHaveText([
      new RegExp(OTHER_CHANNEL_NAME),
      /Canal Recente/,
    ]);
    await expect(names(page, "Mensagens diretas")).toHaveText([
      new RegExp(SECOND_DM_NAME),
      new RegExp(OTHER_USER_NAME),
    ]);
    await expect(names(page, "Grupos")).toHaveText([
      new RegExp(SECOND_GROUP_NAME),
      new RegExp(GROUP_DM_NAME),
    ]);

    // A reload recomputes the same order from the same persisted state.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Canais" })).toBeVisible();
    await expect(names(page, "Canais")).toHaveText([
      new RegExp(OTHER_CHANNEL_NAME),
      /Canal Recente/,
    ]);
    await expect(page).toHaveURL(new RegExp(`/chat/channel/${primaryChannelId}$`));
  });

  test("mensagem recebida move a conversa ao topo sem tocar nas outras seções", async ({
    page,
  }, testInfo) => {
    const { scenario, primaryChannelId } = await openOrderedSidebar(page, testInfo);

    await emitMessageCreated(page, scenario, {
      kind: "channel",
      targetId: primaryChannelId,
      message: makeMessage({
        id: `${primaryChannelId}-incoming`,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_text: "chegou agora",
        created_at: "2026-07-30T10:00:00Z",
        updated_at: "2026-07-30T10:00:00Z",
      }),
    });

    await expect(names(page, "Canais")).toHaveText([
      /Canal Recente/,
      new RegExp(OTHER_CHANNEL_NAME),
    ]);
    // The other two sections did not move: a channel event is a channel event.
    await expect(names(page, "Mensagens diretas")).toHaveText([
      new RegExp(SECOND_DM_NAME),
      new RegExp(OTHER_USER_NAME),
    ]);
    await expect(names(page, "Grupos")).toHaveText([
      new RegExp(SECOND_GROUP_NAME),
      new RegExp(GROUP_DM_NAME),
    ]);
    // The conversation on screen stays open and stays selected where it landed.
    await expect(page).toHaveURL(new RegExp(`/chat/channel/${primaryChannelId}$`));
    await expect(names(page, "Canais").first()).toHaveAttribute("aria-current", "true");
  });

  test("mensagem enviada move a DM ao topo quando o servidor confirma", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openOrderedSidebar(page, testInfo);

    await expect(names(page, "Mensagens diretas")).toHaveText([
      new RegExp(SECOND_DM_NAME),
      new RegExp(OTHER_USER_NAME),
    ]);

    // What the server broadcasts after persisting the user's own message: the
    // sidebar promotes on that confirmation, never on a local clock.
    await emitMessageCreated(page, scenario, {
      kind: "dm",
      targetId: "e2e-dm-other",
      message: makeMessage({
        id: "e2e-dm-other-sent",
        sender_id: CURRENT_USER_ID,
        sender_display_name: CURRENT_USER_NAME,
        body_text: "enviada por mim",
        created_at: "2026-07-31T09:00:00Z",
        updated_at: "2026-07-31T09:00:00Z",
      }),
    });

    await expect(names(page, "Mensagens diretas")).toHaveText([
      new RegExp(OTHER_USER_NAME),
      new RegExp(SECOND_DM_NAME),
    ]);
    await expect(names(page, "Canais")).toHaveText([
      new RegExp(OTHER_CHANNEL_NAME),
      /Canal Recente/,
    ]);
  });

  test("mantém a navegação por teclado na ordem renderizada", async ({ page }, testInfo) => {
    await openOrderedSidebar(page, testInfo);

    await page.getByRole("button", { name: "Nova conversa" }).focus();
    if (redesign) {
      // The search sits between the header and the list there.
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Buscar no NChat" })).toBeFocused();
    }
    // Since issue #779 the section's own collapse button is the first stop,
    // ahead of its rows (issue #1005 removed the "show unread" switch stop).
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Canais", exact: true })).toBeFocused();
    for (const expected of [OTHER_CHANNEL_NAME, "Canal Recente"]) {
      await page.keyboard.press("Tab");
      await expect(names(page, "Canais").filter({ hasText: expected })).toBeFocused();
      await page.keyboard.press("Tab");
      // Since issue #527 the row's second tab stop is the actions menu, not a
      // pin: the pin became state and takes no tab stop at all.
      await expect(
        page.getByRole("button", { name: `Mais opções para canal ${expected}` }),
      ).toBeFocused();
    }
  });
});

/**
 * ISSUE #527 — "…" means actions and a pin means pinned. Fixing and unfixing
 * moved into the row's action menu; the pin is no longer clickable.
 */
function rowMenu(page: Page, name: string) {
  return page.getByRole("button", { name: `Mais opções para ${name}` });
}

test.describe("sidebar — conversas fixadas", () => {
  test("fixa e desafixa pelo menu, em sua própria categoria e preservando a seleção", async ({
    page,
  }, testInfo) => {
    const { scenario, targetId } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];
    scenario.sidebarChannels.push({
      id: "e2e-channel-pinned",
      slug: "fixado",
      display_name: "Canal Fixável",
      type: "public",
      can_write: true,
      unread_count: 2,
      last_message_at: "2026-08-13T10:00:00Z",
    });

    await page.reload();
    const channels = optionsIn(page, "Canais");
    await expect(channels).toHaveText([/Canal Fixável/, new RegExp(channel.display_name)]);
    // The pin is not an action any more, on any row.
    await expect(page.getByRole("button", { name: /^Fixar .* no topo$/ })).toHaveCount(0);

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Fixar no topo" }).click();
    await expect
      .poll(() => scenario.requests.sidebarPins)
      .toEqual([{ targetId: channel.id, action: "add" }]);
    await expect(optionsIn(page, "Canais")).toHaveText([
      new RegExp(channel.display_name),
      /Canal Fixável/,
    ]);
    await expect(section(page, "Mensagens diretas").getByRole("link")).toHaveCount(1);
    await expect(section(page, "Grupos").getByRole("link")).toHaveCount(1);
    // Neither opening the menu nor running an action changed the conversation.
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));
    // The first menu closes after its action, and the row's reorder settles,
    // before the second one opens — otherwise the reopened trigger can be
    // mid-reorder when clicked, an unrelated timing race this assertion
    // makes deterministic rather than papering over with a longer timeout.
    await expect(page.getByRole("menu")).toHaveCount(0);

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Desafixar" }).click();
    await expect.poll(() => scenario.requests.sidebarPins).toHaveLength(2);
    await expect(optionsIn(page, "Canais")).toHaveText([
      /Canal Fixável/,
      new RegExp(channel.display_name),
    ]);
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));
  });

  test("abre o menu pelo teclado e fixa sem sair da conversa", async ({ page }, testInfo) => {
    const { scenario, targetId } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];

    await rowMenu(page, `canal ${channel.display_name}`).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Enter");

    await expect
      .poll(() => scenario.requests.sidebarPins)
      .toEqual([{ targetId: channel.id, action: "add" }]);
    await expect(page.getByRole("menu")).toHaveCount(0);
    // Focus came back to the trigger, and nothing navigated.
    await expect(rowMenu(page, `canal ${channel.display_name}`)).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));
  });

  // A 1:1 conversation has no membership to leave and no title of its own, so
  // neither action exists for it. A group has both (issue #527).
  test("nunca oferece Sair nem Renomear em uma conversa direta", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    await rowMenu(page, `conversa com ${OTHER_USER_NAME}`).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /sair/i })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: /renomear/i })).toHaveCount(0);
    // What a DM does get.
    await expect(page.getByRole("menuitem", { name: "Silenciar notificações" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Detalhes da conversa" })).toBeVisible();
  });

  test("oferece sair e renomear em um grupo", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    await rowMenu(page, `grupo ${GROUP_DM_NAME}`).click();
    await expect(page.getByRole("menuitem", { name: "Renomear grupo" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Sair do grupo" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Detalhes do grupo" })).toBeVisible();
  });

  /**
   * The sidebar's nav is a scrollport (`overflow-y: auto`), so a popup rendered
   * inside it was clipped at its bottom edge: on the last row the menu was cut
   * in half or invisible. The assertion is geometric but not pixel-perfect —
   * every item must have a real box inside the viewport, and the last one must
   * actually be clickable, which is what a clipped menu fails.
   */
  test("mostra o menu inteiro na última linha de uma sidebar rolável", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    for (let index = 0; index < 24; index += 1) {
      scenario.sidebarChannels.push({
        id: `e2e-channel-scroll-${index}`,
        slug: `rolagem-${index}`,
        display_name: `Canal Rolagem ${index}`,
        type: "public",
        can_write: true,
        unread_count: 0,
        last_message_at: "2026-08-13T10:00:00Z",
      });
    }
    // Short enough that the list cannot fit, which is the whole premise.
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.reload();

    const nav = page.locator(".chat-sidebar__nav");
    await expect(nav).toBeVisible();
    const scrollToBottom = () =>
      nav.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
    // Without a real scroll there is nothing to clip and the test proves nothing.
    expect(await scrollToBottom()).toBeGreaterThan(0);

    // The last rows, not just the last one: the row flush with the scrollport's
    // bottom edge and the rows just above it fail differently, and it was one of
    // the latter — far enough from the window's bottom to open downwards, too
    // close to the scrollport's to fit inside it — that used to be cut off.
    const triggers = nav.locator(".chat-sidebar__actions-trigger");
    const total = await triggers.count();
    expect(total).toBeGreaterThan(4);

    const viewport = page.viewportSize()!;
    for (let index = total - 4; index < total; index += 1) {
      await scrollToBottom();
      await triggers.nth(index).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();

      // Geometry plus a hit test on every item. The hit test is the part that
      // catches clipping: an ancestor's `overflow` does not change an element's
      // layout box, so a clipped item still reports a bounding box — but the
      // point at its centre belongs to whatever is painted there instead.
      const items = await menu.evaluate((node) =>
        Array.from(node.querySelectorAll('[role="menuitem"]')).map((item) => {
          const box = item.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            width: box.width,
            height: box.height,
            top: box.top,
            bottom: box.bottom,
            left: box.left,
            right: box.right,
            reachable: node.contains(hit),
          };
        }),
      );
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(item.width).toBeGreaterThan(0);
        expect(item.height).toBeGreaterThan(0);
        expect(item.top).toBeGreaterThanOrEqual(0);
        expect(item.bottom).toBeLessThanOrEqual(viewport.height);
        expect(item.left).toBeGreaterThanOrEqual(0);
        expect(item.right).toBeLessThanOrEqual(viewport.width);
        expect(item.reachable).toBe(true);
      }

      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  });

  // Archiving and hiding are deliberately out of scope for this branch, so they
  // must not appear anywhere — not even disabled.
  test("nunca oferece arquivar ou ocultar", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    for (const name of [`conversa com ${OTHER_USER_NAME}`, `grupo ${GROUP_DM_NAME}`]) {
      await rowMenu(page, name).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /arquivar|ocultar/i })).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
  });
});

/**
 * ISSUE #527 — renaming a channel. The capability decides only what the menu
 * offers; the endpoint decides whether the write lands.
 */
test.describe("sidebar — renomear canal", () => {
  test("renomeia pelo menu e o novo nome persiste após recarregar", async ({ page }, testInfo) => {
    const { scenario, targetId } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];
    channel.can_rename = true;
    await page.reload();

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Renomear canal" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Nome do canal")).toHaveValue(channel.display_name);
    await dialog.getByLabel("Nome do canal").fill("Plataforma");
    await dialog.getByRole("button", { name: "Salvar" }).click();

    await expect
      .poll(() => scenario.requests.channelRenames)
      .toEqual([{ channelId: channel.id, displayName: "Plataforma" }]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(optionsIn(page, "Canais").filter({ hasText: "Plataforma" })).toHaveCount(1);
    // The rename did not open the renamed channel.
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));

    await page.reload();
    await expect(optionsIn(page, "Canais").filter({ hasText: "Plataforma" })).toHaveCount(1);
  });

  test("não oferece renomear quando o servidor não concede a permissão", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Renomear canal" })).toHaveCount(0);
  });

  // The menu is presentation. A caller the server refuses is refused, and the
  // sidebar keeps showing the persisted name rather than the attempted one.
  test("mantém o nome persistido quando o servidor recusa a renomeação", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];
    channel.can_rename = true;
    await page.reload();

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Renomear canal" }).click();
    // The server revokes the capability between the menu opening and the submit.
    channel.can_rename = false;

    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Nome do canal").fill("Plataforma");
    await dialog.getByRole("button", { name: "Salvar" }).click();

    await expect(dialog.getByRole("alert")).toContainText(/permissão/i);
    await expect(dialog).toBeVisible();
    await expect(optionsIn(page, "Canais").filter({ hasText: "Plataforma" })).toHaveCount(0);
    await expect(optionsIn(page, "Canais").filter({ hasText: channel.display_name })).toHaveCount(
      1,
    );
  });
});

/**
 * ISSUE #437 — the footer identifies the *authenticated* user. These cover the
 * two shapes the contract allows (with and without a picture) plus the settings
 * control's reachability, by role and by keyboard — never by pixel.
 */
test.describe("sidebar — rodapé do usuário autenticado", () => {
  // The footer's identity is the status control (issue #798); the profile is
  // in the account menu.
  const userLink = (page: Page) => page.getByRole("button", { name: /definir status/i });

  test("mostra o nome real e o Blobatar quando não há foto", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    await expect(userLink(page)).toContainText(CURRENT_USER_NAME);
    const avatar = userLink(page).locator("img");
    await expect(avatar).toHaveAttribute("src", /^data:image\/svg\+xml/);
    const source = await avatar.getAttribute("src");
    await page.reload();
    await expect(avatar).toHaveAttribute("src", source!);
    // Never the placeholder identity this issue removed.
    await expect(page.getByTestId("chat-sidebar")).not.toContainText("Usuário");
  });

  test("mostra a foto configurada quando existe", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    // Registered after the helper's default, so it takes precedence; the reload
    // is what makes the sidebar ask again.
    await page.route("**/api/auth/me", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            id: CURRENT_USER_ID,
            display_name: CURRENT_USER_NAME,
            avatar_url: "/assets/nic-labs-icon.png",
          },
        }),
      }),
    );
    await page.reload();

    await expect(userLink(page).locator("img")).toHaveAttribute("src", "/assets/nic-labs-icon.png");
  });

  test("mantém o menu da conta acionável por mouse e por teclado", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);

    const trigger = page.getByRole("button", { name: /menu da conta/i });

    await userLink(page).focus();
    // Issue #798: the status control comes before the account menu, in
    // reading order.
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    // ISSUE #672 — SidebarUserMenu deliberately has no "Administração" item:
    // there is no real capability authority on the client to gate it on, so
    // the menu stays honest about what it can actually do (Meu perfil, Sair)
    // rather than pointing at an admin action nothing here can verify.
    const profile = page.getByRole("menuitem", { name: "Meu perfil" });
    await expect(profile).toHaveAttribute("href", "/profile");
    // The menu focuses its first item on open — no extra Tab/ArrowDown needed.
    await expect(profile).toBeFocused();
    await profile.click();
    await expect(page).toHaveURL(/\/profile$/);
  });

  test("mantém o rodapé utilizável em largura reduzida", async ({ page }, testInfo) => {
    await openChatWithAllThreeCategories(page, testInfo);
    // Issue #467: below the drawer breakpoint the navigation is no longer a
    // permanent column, so it is opened before the footer inside it can be
    // asserted on. Narrowing after the load also exercises the resize itself.
    await page.setViewportSize({ width: 360, height: 720 });
    await openConversationList(page);

    const settings = page.getByRole("button", { name: /menu da conta/i });
    await expect(settings).toBeVisible();
    // The drawer slides in over 180ms, and its `visibility` flips on the very
    // first frame — so the link is "visible" while the panel is still moving.
    // boundingBox() does not wait for stability and the two reads below are two
    // separate round-trips, which would sample the sidebar's edge earlier (and
    // therefore further left) than the link's: an apparent overflow produced
    // entirely by the animation. Waiting for the slide to settle is what makes
    // both reads describe the same, final layout. Nothing about the assertion
    // itself changes.
    await page.waitForFunction(() => {
      const drawer = document.querySelector('[data-testid="chat-sidebar"]');
      return drawer !== null && getComputedStyle(drawer).transform === "none";
    });

    // The settings control stays inside the sidebar instead of being pushed out.
    const sidebar = await page.getByTestId("chat-sidebar").boundingBox();
    const box = await settings.boundingBox();
    expect(sidebar).not.toBeNull();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(sidebar!.x + sidebar!.width + 1);
  });
});

/**
 * ISSUE #527 — the actions the row menu gained: silencing, renaming a group and
 * leaving. Each drives the real endpoints through the mocked contract, so the
 * state a scenario builds survives a reload the way it would in production.
 */
test.describe("sidebar — silenciar notificações", () => {
  test("silencia e reativa um canal, mantendo o estado", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Silenciar notificações" }).click();

    await expect
      .poll(() => scenario.requests.mutes)
      .toEqual([{ targetType: "channel", targetId: channel.id, muted: true }]);
    // The menu closed, and reopening reflects the persisted preference.
    await expect(page.getByRole("menu")).toHaveCount(0);
    await rowMenu(page, `canal ${channel.display_name}`).click();
    await expect(page.getByRole("menuitem", { name: "Ativar notificações" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Silenciar notificações" })).toHaveCount(0);

    await page.getByRole("menuitem", { name: "Ativar notificações" }).click();
    await expect.poll(() => scenario.requests.mutes).toHaveLength(2);

    // It survives a reload, because the preference is the server's and not the
    // client's.
    await page.reload();
    await rowMenu(page, `canal ${channel.display_name}`).click();
    await expect(page.getByRole("menuitem", { name: "Silenciar notificações" })).toBeVisible();
  });

  test("silencia uma conversa direta", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);

    await rowMenu(page, `conversa com ${OTHER_USER_NAME}`).click();
    await page.getByRole("menuitem", { name: "Silenciar notificações" }).click();

    await expect.poll(() => scenario.requests.mutes.map((m) => m.targetType)).toEqual(["dm"]);
  });

  test("não oferece silenciar no canal Geral", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];
    channel.is_general = true;
    await page.reload();

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /notificações/i })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: /renomear/i })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: /sair/i })).toHaveCount(0);
    // What the general channel does keep.
    await expect(page.getByRole("menuitem", { name: "Fixar no topo" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Detalhes do canal" })).toBeVisible();
  });
});

test.describe("sidebar — renomear grupo", () => {
  test("renomeia pelo menu e o novo nome persiste", async ({ page }, testInfo) => {
    const { scenario, targetId } = await openChatWithAllThreeCategories(page, testInfo);
    const group = scenario.sidebarDMs.find((dm) => dm.type === "group");
    if (!group) throw new Error("fixture must carry a group");

    await rowMenu(page, `grupo ${group.name}`).click();
    await page.getByRole("menuitem", { name: "Renomear grupo" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Nome do grupo")).toHaveValue(group.name);
    await dialog.getByLabel("Nome do grupo").fill("Piloto MVP");
    await dialog.getByRole("button", { name: "Salvar" }).click();

    await expect
      .poll(() => scenario.requests.groupRenames)
      .toEqual([{ conversationId: group.id, title: "Piloto MVP" }]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(section(page, "Grupos").getByRole("link")).toHaveText([/Piloto MVP/]);
    // The rename did not open the renamed group.
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));

    await page.reload();
    await expect(section(page, "Grupos").getByRole("link")).toHaveText([/Piloto MVP/]);
  });

  test("mostra o evento de renomeação na timeline do grupo", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const group = scenario.sidebarDMs.find((dm) => dm.type === "group");
    if (!group) throw new Error("fixture must carry a group");
    const previousName = group.name;

    await rowMenu(page, `grupo ${previousName}`).click();
    await page.getByRole("menuitem", { name: "Renomear grupo" }).click();
    await page.getByRole("dialog").getByLabel("Nome do grupo").fill("Piloto MVP");
    await page.getByRole("dialog").getByRole("button", { name: "Salvar" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Open the group and read the event the server persisted. It is a discrete
    // timeline line, never a message bubble.
    await section(page, "Grupos").getByRole("link").first().click();
    const event = page.getByTestId("chat-system-message");
    await expect(event).toContainText(
      `${CURRENT_USER_NAME} renomeou o grupo de ${previousName} para Piloto MVP`,
    );
    await expect(event.locator("button")).toHaveCount(0);
  });
});

test.describe("sidebar — sair da conversa", () => {
  test("sai de um grupo após confirmação e a linha desaparece", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const group = scenario.sidebarDMs.find((dm) => dm.type === "group");
    if (!group) throw new Error("fixture must carry a group");

    await rowMenu(page, `grupo ${group.name}`).click();
    await page.getByRole("menuitem", { name: "Sair do grupo" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(`Sair de ${group.name}?`);
    // The safe action holds focus, so a stray Enter cannot make someone leave.
    await expect(dialog.getByRole("button", { name: "Cancelar" })).toBeFocused();

    await dialog.getByRole("button", { name: "Sair do grupo" }).click();

    await expect
      .poll(() => scenario.requests.leaves)
      .toEqual([{ targetType: "dm", targetId: group.id }]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(section(page, "Grupos").getByRole("link")).toHaveCount(0);
  });

  test("cancela a saída sem chamar o servidor", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const group = scenario.sidebarDMs.find((dm) => dm.type === "group");
    if (!group) throw new Error("fixture must carry a group");

    await rowMenu(page, `grupo ${group.name}`).click();
    await page.getByRole("menuitem", { name: "Sair do grupo" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancelar" }).click();

    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(scenario.requests.leaves).toEqual([]);
    await expect(section(page, "Grupos").getByRole("link")).toHaveCount(1);
  });

  /**
   * Leaving the conversation on screen (issue #527, code review). The row going
   * away is not enough: the route still names a channel this user is no longer
   * in, and the message area would keep asking for it. The reader is put back on
   * the neutral route instead.
   */
  test("volta para a rota neutra ao sair do canal aberto", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];

    await optionsIn(page, "Canais").filter({ hasText: channel.display_name }).click();
    await expect(page).toHaveURL(new RegExp(`/chat/channel/${channel.id}$`));

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Sair do canal" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Sair do canal" }).click();

    await expect
      .poll(() => scenario.requests.leaves)
      .toEqual([{ targetType: "channel", targetId: channel.id }]);
    await expect(page).toHaveURL(/\/chat$/);
    await expect(
      section(page, "Canais").getByRole("link").filter({ hasText: channel.display_name }),
    ).toHaveCount(0);
  });

  test("sai de um canal normal e a linha desaparece", async ({ page }, testInfo) => {
    const { scenario } = await openChatWithAllThreeCategories(page, testInfo);
    const channel = scenario.sidebarChannels[0];

    await rowMenu(page, `canal ${channel.display_name}`).click();
    await page.getByRole("menuitem", { name: "Sair do canal" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Sair do canal" }).click();

    await expect
      .poll(() => scenario.requests.leaves)
      .toEqual([{ targetType: "channel", targetId: channel.id }]);
    await expect(
      section(page, "Canais").getByRole("link").filter({ hasText: channel.display_name }),
    ).toHaveCount(0);
  });
});

/**
 * ISSUE #1005 (sobre a #779) — cada seção tem um único controle: recolher.
 * Expandida mostra a lista normal; recolhida mostra só as conversas com não
 * lidas; recolhida sem não lidas é só o cabeçalho. Não existe mais a chave
 * "Exibir não lidas quando a seção estiver recolhida".
 *
 * A #1005 era uma tela branca: com uma seção recolhida exibindo não lidas, a
 * sidebar republicava sua navegação ao AppShell a cada render ("Maximum update
 * depth exceeded"). Todo teste aqui recolhe seções com não lidas dentro do app
 * real e falha em qualquer erro não tratado da página.
 */
test.describe("sidebar — seções recolhíveis mostram só não lidas", () => {
  const SECTIONS_KEY = `nchat.sidebar.sections.v1:e2e-workspace:${CURRENT_USER_ID}`;
  const pageErrors = new WeakMap<Page, string[]>();

  test.beforeEach(async ({ page }) => {
    const errors: string[] = [];
    pageErrors.set(page, errors);
    page.on("pageerror", (error) => errors.push(error.message));
  });

  test.afterEach(async ({ page }) => {
    expect(pageErrors.get(page)).toEqual([]);
  });

  function collapseButton(page: Page, title: string) {
    return page.getByRole("button", { name: title, exact: true });
  }

  /** A message from someone else, so opening the conversation reads it (#492). */
  function seedIncoming(scenario: MessagingScenario, kind: "channel" | "dm", id: string) {
    messagesFor(scenario, kind, id).push(
      makeMessage({
        id: `${id}-msg`,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_text: "mensagem não lida",
      }),
    );
  }

  async function emitIncoming(
    page: Page,
    scenario: MessagingScenario,
    kind: "channel" | "dm",
    id: string,
  ) {
    await emitMessageCreated(page, scenario, {
      kind,
      targetId: id,
      message: makeMessage({
        id: `${id}-incoming`,
        sender_id: OTHER_USER_ID,
        sender_display_name: OTHER_USER_NAME,
        body_text: "chegou agora",
        created_at: "2026-08-20T10:00:00Z",
        updated_at: "2026-08-20T10:00:00Z",
      }),
    });
  }

  /**
   * Opens a channel so the DM and group sections hold no active row, with one
   * extra unread 1:1 and one extra unread group next to the fixture's read ones.
   */
  async function openWithUnreadConversations(page: Page, testInfo: TestInfo) {
    const channelId = uniqueId(testInfo, "channel");
    const scenario = createScenario({
      kind: "channel",
      targetId: channelId,
      targetName: "Canal Aberto",
      messages: [makeMessage({ id: `${channelId}-msg`, body_text: "olá" })],
    });
    scenario.sidebarChannels.push({
      id: "e2e-channel-unread",
      slug: "com-nao-lidas",
      display_name: "Canal Com Não Lidas",
      type: "public",
      can_write: true,
      unread_count: 1,
    });
    scenario.sidebarDMs.push(
      {
        id: "e2e-dm-unread",
        type: "direct",
        name: "Pessoa Com Não Lidas",
        unread_count: 1,
        counterpart: { user_id: `${OTHER_USER_ID}-unread`, display_name: "Pessoa Com Não Lidas" },
      },
      { id: "e2e-group-unread", type: "group", name: "Grupo Com Não Lidas", unread_count: 1 },
    );
    seedIncoming(scenario, "channel", "e2e-channel-unread");
    seedIncoming(scenario, "dm", "e2e-dm-unread");
    seedIncoming(scenario, "dm", "e2e-group-unread");
    await installMessagingMocks(page, scenario);
    await page.goto(`/chat/channel/${channelId}`);
    await expect(page.getByRole("heading", { name: "Canais" })).toBeVisible();
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();
    return { scenario, channelId };
  }

  test("Canais: recolher deixa só as não lidas e expandir restaura a lista", async ({
    page,
  }, testInfo) => {
    const { channelId } = await openWithUnreadConversations(page, testInfo);
    const collapse = collapseButton(page, "Canais");

    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await expect(optionsIn(page, "Canais")).toHaveCount(3);
    // Um só controle: a chave antiga não existe mais.
    await expect(page.getByRole("switch")).toHaveCount(0);

    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await expect(optionsIn(page, "Canais")).toHaveText([/Canal Com Não Lidas/]);
    await expect(section(page, "Canais").getByLabel("1 conversa não lida")).toHaveText("1");
    // Recolher é só apresentação: a conversa aberta continua aberta.
    await expect(page).toHaveURL(new RegExp(`/chat/channel/${channelId}$`));
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();

    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await expect(optionsIn(page, "Canais")).toHaveCount(3);
  });

  test("Mensagens diretas: recolhida acompanha não lidas em tempo real e na leitura", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openWithUnreadConversations(page, testInfo);
    const collapse = collapseButton(page, "Mensagens diretas");

    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await expect(optionsIn(page, "Mensagens diretas")).toHaveText([/Pessoa Com Não Lidas/]);

    // Nova DM não lida aparece sem expandir.
    await emitIncoming(page, scenario, "dm", "e2e-dm-other");
    await expect(
      section(page, "Mensagens diretas").getByRole("link", {
        name: new RegExp(`Mensagem direta com ${OTHER_USER_NAME}`),
      }),
    ).toBeVisible();
    await expect(optionsIn(page, "Mensagens diretas")).toHaveCount(2);

    // Abrir e ler tira a DM da seção recolhida; o app segue utilizável.
    await section(page, "Mensagens diretas")
      .getByRole("link", { name: /Pessoa Com Não Lidas/ })
      .click();
    await expect(page).toHaveURL(/\/chat\/dm\/e2e-dm-unread$/);
    await expect(optionsIn(page, "Mensagens diretas")).toHaveText([new RegExp(OTHER_USER_NAME)]);
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();
    await expect(page.getByTestId("chat-sidebar")).toBeVisible();
  });

  test("Grupos: recolhida acompanha não lidas em tempo real e na leitura", async ({
    page,
  }, testInfo) => {
    const { scenario } = await openWithUnreadConversations(page, testInfo);
    const collapse = collapseButton(page, "Grupos");

    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await expect(optionsIn(page, "Grupos")).toHaveText([/Grupo Com Não Lidas/]);

    await emitIncoming(page, scenario, "dm", GROUP_DM_ID);
    await expect(optionsIn(page, "Grupos")).toHaveCount(2);

    await section(page, "Grupos")
      .getByRole("link", { name: /Grupo Com Não Lidas/ })
      .click();
    await expect(page).toHaveURL(/\/chat\/dm\/e2e-group-unread$/);
    await expect(optionsIn(page, "Grupos")).toHaveText([new RegExp(GROUP_DM_NAME)]);
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();

    await collapse.click();
    await expect(optionsIn(page, "Grupos")).toHaveCount(2);
  });

  test("recolhida sem não lidas mostra só o cabeçalho, sem falso vazio", async ({
    page,
  }, testInfo) => {
    const { targetId } = await openChatWithAllThreeCategories(page, testInfo);

    // A conversa aberta é a própria DM do cenário, lida: recolher a esconde,
    // mas a rota e o composer ficam.
    for (const title of ["Canais", "Mensagens diretas", "Grupos"]) {
      await collapseButton(page, title).click();
      await expect(collapseButton(page, title)).toHaveAttribute("aria-expanded", "false");
      await expect(optionsIn(page, title)).toHaveCount(0);
      await expect(section(page, title)).not.toContainText(/Nenhum|Nenhuma/);
    }
    await expect(page.locator(".chat-sidebar__section-unread-count")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/chat/dm/${targetId}$`));
    await expect(page.getByTestId("chat-composer-input")).toBeVisible();
  });

  test("mantém o estado recolhido após recarregar", async ({ page }, testInfo) => {
    await openWithUnreadConversations(page, testInfo);

    await collapseButton(page, "Canais").click();
    await expect(optionsIn(page, "Canais")).toHaveCount(1);

    await page.reload();
    await expect(collapseButton(page, "Canais")).toHaveAttribute("aria-expanded", "false");
    await expect(optionsIn(page, "Canais")).toHaveText([/Canal Com Não Lidas/]);
    await expect(collapseButton(page, "Mensagens diretas")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  test("aceita a preferência antiga da #779 sem derrubar a página", async ({ page }, testInfo) => {
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
      SECTIONS_KEY,
      JSON.stringify({
        channels: { collapsed: false, showUnreadOnly: true },
        directs: { collapsed: true, showUnreadOnly: false },
        groups: { collapsed: true, showUnreadOnly: true },
      }),
    ] as const);
    await openWithUnreadConversations(page, testInfo);

    await expect(collapseButton(page, "Canais")).toHaveAttribute("aria-expanded", "true");
    await expect(optionsIn(page, "Canais")).toHaveCount(3);
    // Recolhida vale "só não lidas", qualquer que fosse a chave antiga.
    await expect(optionsIn(page, "Mensagens diretas")).toHaveText([/Pessoa Com Não Lidas/]);
    await expect(optionsIn(page, "Grupos")).toHaveText([/Grupo Com Não Lidas/]);
  });

  test("opera pelo teclado e passa do cabeçalho direto às não lidas", async ({
    page,
  }, testInfo) => {
    await openWithUnreadConversations(page, testInfo);
    const collapse = collapseButton(page, "Grupos");

    await collapse.focus();
    await page.keyboard.press("Enter");
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await expect(
      section(page, "Grupos").getByRole("link", { name: /Grupo Com Não Lidas/ }),
    ).toBeFocused();

    await collapse.focus();
    await page.keyboard.press(" ");
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await expect(optionsIn(page, "Grupos")).toHaveCount(2);
  });
});
