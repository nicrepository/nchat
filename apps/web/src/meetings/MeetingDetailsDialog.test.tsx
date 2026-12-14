/**
 * MeetingDetailsDialog tests (issue #1058).
 *
 * The view is controlled directly — the store's convergence is meetingRealtime's
 * suite — and the Meeting API is mocked at its functions. These prove what the
 * details show, that each action follows the server's capabilities, and the
 * contract of an edit and a cancellation: the version the reader saw, one
 * request at a time, a conflict the reader resolves, a form never lost.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../lib/api";
import { cancelMeeting, meetingRoster, updateMeeting } from "./meetingApi";
import { MeetingCardActionsContext, type MeetingCardActions } from "./meetingCardActions";
import MeetingDetailsDialog from "./MeetingDetailsDialog";
import { refreshMeeting, type MeetingView } from "./meetingRealtime";
import type { MeetingCapability, MeetingSnapshot } from "./meetingTypes";
import { useMeeting } from "./useMeeting";

vi.mock("./useMeeting", () => ({ useMeeting: vi.fn() }));
vi.mock("./meetingRealtime", () => ({ refreshMeeting: vi.fn() }));
vi.mock("./meetingApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./meetingApi")>()),
  updateMeeting: vi.fn(),
  cancelMeeting: vi.fn(),
  meetingRoster: vi.fn(),
}));

const MEETING = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const CHANNEL = "22222222-2222-4222-8222-222222222222";
const HOUR = 3_600_000;
const ALL: MeetingCapability[] = [
  "meeting:update",
  "meeting:change_join_policy",
  "meeting:cancel",
  "meeting:manage_participants",
  "meeting:join",
];

function snapshot(overrides: Partial<MeetingSnapshot> = {}): MeetingSnapshot {
  const start = Math.floor(Date.now() / HOUR) * HOUR + 48 * HOUR;
  return {
    id: MEETING,
    workspace_id: "11111111-1111-4111-8111-111111111111",
    organizer_user_id: "organizer",
    conversation: { kind: "channel", id: CHANNEL },
    title: "Planejamento",
    description: "Pauta:\n1. metas",
    starts_at: new Date(start).toISOString(),
    ends_at: new Date(start + HOUR).toISOString(),
    timezone: "America/Sao_Paulo",
    join_policy: "invited_only",
    status: "scheduled",
    version: 4,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    participant_count: 3,
    rsvp_summary: { accepted: 1, tentative: 0, declined: 1, pending: 1 },
    organizer_name: "Ana Souza",
    capabilities: ALL,
    ...overrides,
  };
}

let view: MeetingView;
const onClose = vi.fn();

function renderDetails(actions: MeetingCardActions = {}) {
  const tree = () => (
    <MeetingCardActionsContext.Provider value={actions}>
      <MeetingDetailsDialog
        meetingId={MEETING}
        conversationLabel={() => "Canal #produto"}
        onClose={onClose}
      />
    </MeetingCardActionsContext.Provider>
  );
  const utils = render(tree());
  /** The store moved on: the details show the new view. */
  const showing = (next: MeetingView) => {
    view = next;
    utils.rerender(tree());
  };
  return { ...utils, showing };
}

const dialog = () => screen.getByTestId("meeting-details");
const pressEscape = () => fireEvent(dialog(), new Event("cancel", { cancelable: true }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  view = { state: "ready", meeting: snapshot() };
  vi.mocked(useMeeting).mockImplementation(() => view);
  vi.mocked(meetingRoster).mockResolvedValue({
    items: [
      { user_id: "organizer", role: "organizer", rsvp: "accepted", display_name: "Ana Souza" },
      { user_id: "u2", role: "attendee", rsvp: "declined", display_name: "" },
    ],
  });
});

afterEach(() => vi.clearAllMocks());

describe("what the details show", () => {
  it("shows the meeting as its read says, and its roster", async () => {
    renderDetails();
    expect(screen.getByRole("dialog", { name: "Planejamento" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Planejamento" })).toHaveFocus();
    expect(screen.getByText("Agendada")).toBeInTheDocument();
    expect(screen.getByText("Ana Souza", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("1 h")).toBeInTheDocument();
    expect(screen.getByText("Canal #produto")).toBeInTheDocument();
    expect(screen.getByText("Somente pessoas convidadas")).toBeInTheDocument();
    expect(screen.getByText("1 confirmado · 1 não vai · 1 pendente")).toBeInTheDocument();
    // The description is text, line breaks and all.
    expect(screen.getByText(/Pauta:/).textContent).toBe("Pauta:\n1. metas");
    const people = await screen.findByRole("list");
    expect(within(people).getByText("Organização · Confirmado")).toBeInTheDocument();
    expect(within(people).getByText("Conta indisponível")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Participantes (3)" })).toBeInTheDocument();
  });

  it("pages the roster and offers a retry when it fails", async () => {
    vi.mocked(meetingRoster)
      .mockResolvedValueOnce({
        items: [{ user_id: "a", role: "organizer", rsvp: "accepted", display_name: "Ana" }],
        next_cursor: "a",
      })
      .mockRejectedValueOnce(new ApiRequestError(503, "x", ""))
      .mockResolvedValueOnce({
        items: [{ user_id: "a", role: "organizer", rsvp: "accepted", display_name: "Ana" }],
        next_cursor: "a",
      })
      .mockResolvedValueOnce({
        items: [{ user_id: "b", role: "cohost", rsvp: "tentative", display_name: "Bia" }],
      });
    renderDetails();
    await userEvent.click(
      await screen.findByRole("button", { name: "Mostrar mais participantes" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível carregar");
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Mostrar mais participantes" }),
    );
    expect(await screen.findByText("Bia")).toBeInTheDocument();
    expect(vi.mocked(meetingRoster).mock.calls.map((call) => call[1])).toEqual(["", "a", "", "a"]);
    expect(screen.queryByRole("button", { name: "Mostrar mais participantes" })).toBeNull();
  });

  it("reads the roster again when the read says it changed", async () => {
    const { showing } = renderDetails();
    await screen.findByRole("list");
    showing({ state: "ready", meeting: snapshot({ participant_count: 4 }) });
    await waitFor(() => expect(meetingRoster).toHaveBeenCalledTimes(2));
  });

  it("reads a server from before #1058 without inventing what it did not send", () => {
    view = {
      state: "ready",
      meeting: snapshot({
        description: "",
        organizer_name: undefined,
        rsvp_summary: undefined,
        participant_count: undefined,
        capabilities: undefined,
      }),
    };
    renderDetails();
    expect(screen.getByText("Pessoa organizadora indisponível")).toBeInTheDocument();
    expect(screen.queryByText("Respostas")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Descrição" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Participantes" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Editar|Cancelar reunião/ })).toBeNull();
  });

  it("keeps the last state on screen when a refresh fails", () => {
    view = { state: "error", meeting: snapshot() };
    renderDetails();
    expect(screen.getByText(/Os dados podem estar desatualizados/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Planejamento" })).toBeInTheDocument();
  });

  it("says a meeting the reader may not see is unavailable, and offers nothing", () => {
    view = { state: "unavailable", meeting: null };
    renderDetails();
    expect(screen.getByText("Esta reunião não está disponível para você.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Editar|Cancelar|Copiar/ })).toBeNull();
    expect(meetingRoster).not.toHaveBeenCalled();
  });
});

describe("actions follow the server's capabilities", () => {
  it("offers only the link to a reader who may do nothing else", () => {
    view = { state: "ready", meeting: snapshot({ capabilities: [] }) };
    renderDetails({ join: vi.fn() });
    expect(screen.getByRole("button", { name: "Copiar link" })).toBeInTheDocument();
    for (const name of ["Editar", "Cancelar reunião", "Entrar"])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });

  // Issue #1060: inside the window the server told this reader, and only
  // when someone provides joining.
  it("offers Entrar only inside the reader's join window, when joining exists", () => {
    const join = vi.fn();
    const open = {
      join_opens_at: new Date(Date.now() - 60_000).toISOString(),
      join_closes_at: new Date(Date.now() + HOUR).toISOString(),
    };
    view = { state: "ready", meeting: snapshot(open) };
    const { showing } = renderDetails({ join });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));
    expect(join).toHaveBeenCalledWith(MEETING);
    // Not yet open.
    const later = {
      join_opens_at: new Date(Date.now() + HOUR).toISOString(),
      join_closes_at: new Date(Date.now() + 2 * HOUR).toISOString(),
    };
    showing({ state: "ready", meeting: snapshot(later) });
    expect(screen.queryByRole("button", { name: "Entrar" })).toBeNull();
    // No window: the reader may not join, or calls are closed.
    showing({ state: "ready", meeting: snapshot() });
    expect(screen.queryByRole("button", { name: "Entrar" })).toBeNull();
  });

  it("offers no Entrar where nobody provides joining", () => {
    view = {
      state: "ready",
      meeting: snapshot({
        join_opens_at: new Date(Date.now() - 60_000).toISOString(),
        join_closes_at: new Date(Date.now() + HOUR).toISOString(),
      }),
    };
    renderDetails();
    expect(screen.queryByRole("button", { name: "Entrar" })).toBeNull();
  });

  it("copies the link that opens these details, or shows it when it cannot", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderDetails();
    const url = `${window.location.origin}/chat/channel/${CHANNEL}?meeting=${MEETING}`;
    fireEvent.click(screen.getByRole("button", { name: "Copiar link" }));
    expect(await screen.findByText("Link copiado.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(url);
    fireEvent.click(screen.getByRole("button", { name: "Copiar link" }));
    expect(await screen.findByRole("textbox", { name: "Link da reunião" })).toHaveValue(url);
  });
});

describe("copying the link without a clipboard", () => {
  it("shows the link, selected when focused, to copy by hand", () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Copiar link" }));
    expect(screen.getByText("Não foi possível copiar. Copie o link abaixo:")).toBeInTheDocument();
    const link = screen.getByRole("textbox", { name: "Link da reunião" });
    fireEvent.focus(link);
    expect((link as HTMLInputElement).selectionEnd).toBe((link as HTMLInputElement).value.length);
  });
});

describe("editing", () => {
  async function startEditing() {
    const utils = renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    const title = screen.getByLabelText("Título (obrigatório)");
    expect(title).toHaveFocus();
    await userEvent.clear(title);
    await userEvent.type(title, "Revisão");
    return utils;
  }

  it("saves only what changed against the version on screen, then shows the meeting", async () => {
    vi.mocked(updateMeeting).mockResolvedValue(snapshot({ title: "Revisão", version: 5 }));
    await startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await screen.findByText("Alterações salvas.");
    expect(updateMeeting).toHaveBeenCalledWith(MEETING, 4, { title: "Revisão" });
    expect(refreshMeeting).toHaveBeenCalledWith(MEETING);
    expect(screen.getByRole("heading", { name: "Planejamento" })).toHaveFocus();
  });

  it("sends one request however often it is submitted", async () => {
    const pending = deferred<MeetingSnapshot>();
    vi.mocked(updateMeeting).mockReturnValue(pending.promise);
    await startEditing();
    const form = screen.getByRole("form", { name: "Editar reunião" });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(screen.getByRole("button", { name: "Salvando…" })).toBeDisabled();
    expect(updateMeeting).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(snapshot({ version: 5 })));
  });

  it("refuses an invalid form without a request and points at the field", async () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    const title = screen.getByLabelText("Título (obrigatório)");
    await userEvent.clear(title);
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    expect(title).toHaveFocus();
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(updateMeeting).not.toHaveBeenCalled();
  });

  it("closes an untouched edit without a request", () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    expect(updateMeeting).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Editar" })).toBeInTheDocument();
  });

  it("keeps the form and unlocks it when the server refuses", async () => {
    vi.mocked(updateMeeting).mockRejectedValue(new ApiRequestError(400, "bad_request", ""));
    await startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Revise os campos");
    expect(screen.getByLabelText("Título (obrigatório)")).toHaveValue("Revisão");
    expect(screen.getByRole("button", { name: "Salvar alterações" })).toBeEnabled();
  });

  it("resolves a conflict: the reader's changes over the version read after it", async () => {
    vi.mocked(updateMeeting)
      .mockRejectedValueOnce(new ApiRequestError(412, "stale_version", ""))
      .mockResolvedValueOnce(snapshot({ title: "Revisão", version: 6 }));
    const { showing } = await startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Outra pessoa alterou");
    expect(refreshMeeting).toHaveBeenCalledWith(MEETING);
    expect(screen.getByLabelText("Título (obrigatório)")).toHaveValue("Revisão");
    // Not before the current version has been read.
    expect(screen.getByRole("button", { name: "Carregando a versão atual…" })).toBeDisabled();
    showing({ state: "ready", meeting: snapshot({ description: "Outra pauta", version: 5 }) });
    fireEvent.click(screen.getByRole("button", { name: "Salvar mesmo assim" }));
    await screen.findByText("Alterações salvas.");
    // Only the title: the other person's description stays.
    expect(updateMeeting).toHaveBeenLastCalledWith(MEETING, 5, { title: "Revisão" });
  });

  it("discards the reader's changes in a conflict when they choose to", async () => {
    vi.mocked(updateMeeting).mockRejectedValueOnce(new ApiRequestError(412, "stale_version", ""));
    await startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Salvar alterações" }));
    fireEvent.click(await screen.findByRole("button", { name: "Descartar minhas alterações" }));
    expect(screen.getByRole("button", { name: "Editar" })).toBeInTheDocument();
    expect(updateMeeting).toHaveBeenCalledTimes(1);
  });

  it("shows the join policy but lets only who may change it edit it", () => {
    view = { state: "ready", meeting: snapshot({ capabilities: ["meeting:update"] }) };
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    expect(screen.getByLabelText("Quem pode entrar")).toBeDisabled();
    expect(
      screen.getByText("Somente quem organiza a reunião altera quem pode entrar."),
    ).toBeInTheDocument();
  });

  it("asks before Escape drops changes, and leaves an untouched edit at once", async () => {
    await startEditing();
    pressEscape();
    expect(screen.getByText("Descartar as alterações desta edição?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continuar editando" }));
    expect(screen.getByLabelText("Título (obrigatório)")).toHaveValue("Revisão");
    pressEscape();
    fireEvent.click(screen.getByRole("button", { name: "Descartar alterações" }));
    expect(screen.getByText("Planejamento", { selector: "h2" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    pressEscape();
    expect(screen.getByRole("button", { name: "Editar" })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("cancelling", () => {
  it("asks explicitly, and Manter reunião returns to where the reader was", () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar reunião" }));
    const question = screen.getByRole("alertdialog", {
      name: "Cancelar a reunião “Planejamento”?",
    });
    expect(question).toHaveFocus();
    expect(question).toHaveTextContent("continua no histórico");
    fireEvent.click(within(question).getByRole("button", { name: "Manter reunião" }));
    expect(screen.getByRole("button", { name: "Cancelar reunião" })).toHaveFocus();
    expect(cancelMeeting).not.toHaveBeenCalled();
  });

  it("cancels the version on screen once, and says the meeting stays in history", async () => {
    const pending = deferred<MeetingSnapshot>();
    vi.mocked(cancelMeeting).mockReturnValue(pending.promise);
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar reunião" }));
    const confirm = within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Cancelar reunião",
    });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(screen.getByRole("button", { name: "Cancelando…" })).toBeDisabled();
    pressEscape();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await act(async () => pending.resolve(snapshot({ status: "cancelled", version: 5 })));
    expect(cancelMeeting).toHaveBeenCalledTimes(1);
    expect(cancelMeeting).toHaveBeenCalledWith(MEETING, 4);
    expect(screen.getByText(/Reunião cancelada/)).toBeInTheDocument();
    expect(refreshMeeting).toHaveBeenCalledWith(MEETING);
  });

  it("asks again after a stale version, once the current one is read", async () => {
    vi.mocked(cancelMeeting)
      .mockRejectedValueOnce(new ApiRequestError(412, "stale_version", ""))
      .mockResolvedValueOnce(snapshot({ status: "cancelled", version: 6 }));
    const { showing } = renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar reunião" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancelar reunião" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("A reunião mudou");
    expect(screen.getByRole("button", { name: "Carregando a versão atual…" })).toBeDisabled();
    showing({ state: "ready", meeting: snapshot({ title: "Planejamento Q4", version: 5 }) });
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancelar reunião" }),
    );
    await screen.findByText(/Reunião cancelada/);
    expect(cancelMeeting).toHaveBeenLastCalledWith(MEETING, 5);
  });

  it("explains a meeting that can no longer be cancelled", async () => {
    vi.mocked(cancelMeeting).mockRejectedValue(new ApiRequestError(409, "conflict", ""));
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar reunião" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancelar reunião" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("encerrada ou cancelada");
  });
});

describe("closing", () => {
  it("steps back one layer per Escape, then closes", () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar reunião" }));
    pressEscape();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
    expect(dialog()).not.toHaveAttribute("open");
  });

  it("closes from its button", () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Fechar detalhes da reunião" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
