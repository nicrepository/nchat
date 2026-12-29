import type { Locator, Page } from "@playwright/test";

/**
 * Which look the suite is running against (issue #1392). The specs hold for
 * both: what they check is the same, and the few steps that differ are here.
 */
export const redesign = process.env.NCHAT_E2E_LOOK === "redesign";

/** Why a spec about a part only the current look has is skipped in the redesign. */
export const onlyCurrentLook = (covered: string) => `só no visual atual; no redesenho: ${covered}`;

/** The meeting's title field: the redesign marks what is optional instead. */
export const meetingTitle = redesign ? "Título" : "Título (obrigatório)";

/** The logo, which leads home. */
export const brandLink = redesign ? "Nchat" : "Nchat — Workspace Nic-Labs";

/** The control that stands for the list on a small screen, where focus returns to. */
export const listControl = (page: Page) =>
  redesign
    ? page
        .getByRole("navigation", { name: "Seções", exact: true })
        .getByRole("link", { name: "Conversas" })
    : page.getByTestId("chat-nav-toggle");

/** Brings the conversation list to a small screen, from wherever the page is. */
export async function openConversationList(page: Page) {
  const back = page.getByRole("button", { name: "Voltar" });
  const control = redesign ? listControl(page).or(back).first() : listControl(page);
  await control.click();
}

/** The composer's formatting: on a phone the redesign keeps it in a sheet of its own. */
export async function openFormatting(page: Page): Promise<Locator> {
  const more = page.getByRole("button", { name: "Mais opções da mensagem" });
  if (!redesign || !(await more.isVisible())) return page.getByTestId("chat-composer-box");
  await more.click();
  return page.getByRole("dialog", { name: "Mais opções da mensagem" });
}

/** "Nova conversa" ready to choose the people of a group. */
export async function chooseGroup(dialog: Locator) {
  // In the redesign two people make a group: the mode is only about people.
  await dialog.getByRole("radio", { name: redesign ? "Pessoas" : "Grupo" }).check();
}

/** From the people of the group to its name and picture. */
export async function continueToGroupIdentity(dialog: Locator) {
  const next = redesign ? "Imagem do grupo" : "Continuar";
  await dialog.getByRole("button", { name: next }).click();
}

/** What the group's picture shows: in the redesign, its own button is the preview. */
export const groupPreview = (dialog: Locator, kind: "iniciais" | "emoji", shows: string) =>
  redesign
    ? dialog.getByRole("button", { name: "Imagem do grupo" }).getByText(shows, { exact: true })
    : dialog.getByRole("img", { name: `Prévia da identidade: ${kind} ${shows}` });

/** Opens the direct conversation with someone already on the list of results. */
export async function openDirectWith(dialog: Locator, name: string) {
  await dialog.getByRole("button", { name }).click();
  if (redesign) await dialog.getByRole("button", { name: "Conversar" }).click();
}

/** The meeting's invitation to everyone, named after the conversation in the redesign. */
export const inviteEveryone = (dialog: Locator) =>
  redesign
    ? dialog.getByRole("switch", { name: /^Convidar todo o (canal|grupo)/ })
    : dialog.getByRole("checkbox", { name: "Convidar todos os membros elegíveis" });
