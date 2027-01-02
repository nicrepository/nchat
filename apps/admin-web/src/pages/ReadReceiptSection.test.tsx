import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetCSRFToken } from "../api/client";
import { deferred, errorResponse, jsonResponse, renderWithSession } from "../test/harness";
import ReadReceiptSection from "./ReadReceiptSection";

const WORKSPACE = { id: "w1", slug: "default", name: "NChat", status: "active" };
const MODES = ["disabled", "direct", "direct_and_groups", "direct_groups_and_channels"];

const policy = (mode: string, reader_names: boolean) => ({
  workspace: WORKSPACE,
  mode,
  reader_names,
});

function listResponse(policies = [policy("disabled", false)], next: string | null = null) {
  return jsonResponse({
    data: { policies, modes: MODES, pagination: { next_cursor: next, has_more: next !== null } },
  });
}

function show(fetchMock: ReturnType<typeof vi.fn>, editable = true) {
  vi.stubGlobal("fetch", fetchMock);
  renderWithSession(<ReadReceiptSection editable={editable} />, []);
  return fetchMock;
}

const patches = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter((call) => call[1]?.method === "PATCH");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetCSRFToken();
});

describe("ReadReceiptSection", () => {
  it("shows what is stored and offers every mode the server knows", async () => {
    show(vi.fn().mockResolvedValue(listResponse()));
    const select = await screen.findByLabelText("Onde há confirmação de leitura");
    expect(select).toHaveValue("disabled");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Desativados",
      "Apenas DMs diretas",
      "DMs diretas e grupos",
      "DMs diretas, grupos e canais",
    ]);
    expect(screen.getByRole("checkbox", { name: /lista de quem leu/ })).not.toBeChecked();
  });

  it("says who a receipt can identify and that nothing is collected yet", async () => {
    show(vi.fn().mockResolvedValue(listResponse()));
    expect(screen.getByText(/ainda não registra nem mostra/)).toBeInTheDocument();
    expect(screen.getByText(/DMs diretas identificam quem leu/)).toBeInTheDocument();
    expect(screen.getByText(/grupos pequenos/)).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "NChat" })).toBeInTheDocument();
  });

  it("says when the names switch has no effect, without changing it", async () => {
    show(vi.fn().mockResolvedValue(listResponse([policy("direct", true)])));
    const names = await screen.findByRole("checkbox", { name: /lista de quem leu/ });
    expect(names).toHaveAccessibleDescription(/Sem efeito/);
    await userEvent.selectOptions(screen.getByRole("combobox"), "direct_and_groups");
    expect(names).toHaveAccessibleDescription(/Vale só para/);
    expect(names).toBeChecked();
  });

  it("is read-only without the managing capability", async () => {
    show(vi.fn().mockResolvedValue(listResponse()), false);
    expect(await screen.findByRole("combobox")).toBeDisabled();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Salvar política" })).not.toBeInTheDocument();
    expect(screen.getByText("admin.security.manage")).toBeInTheDocument();
  });

  it("saves both fields once and adopts what the server stored", async () => {
    const answer = deferred<Response>();
    const fetchMock = show(
      vi.fn().mockResolvedValueOnce(listResponse()).mockReturnValueOnce(answer.promise),
    );
    await userEvent.selectOptions(await screen.findByRole("combobox"), "direct_and_groups");
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Salvar política" }));
    await userEvent.click(screen.getByRole("button", { name: "Salvando…" }));
    answer.resolve(jsonResponse({ data: { policy: policy("direct", true) } }));

    expect(await screen.findByTestId("admin-receipts-feedback")).toHaveTextContent(
      "Política salva: Apenas DMs diretas.",
    );
    expect(screen.getByRole("combobox")).toHaveValue("direct");
    expect(patches(fetchMock)).toHaveLength(1);
    expect(JSON.parse(String(patches(fetchMock)[0][1].body))).toEqual({
      mode: "direct_and_groups",
      reader_names: true,
    });
  });

  it("reports a refused save as a failure and keeps the choice", async () => {
    show(vi.fn().mockResolvedValueOnce(listResponse()).mockResolvedValue(errorResponse(403)));
    await userEvent.selectOptions(await screen.findByRole("combobox"), "direct");
    await userEvent.click(screen.getByRole("button", { name: "Salvar política" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("não tem permissão");
    expect(screen.getByRole("combobox")).toHaveValue("direct");
  });

  it("says that a notice is missing, not that something failed", async () => {
    show(
      vi
        .fn()
        .mockResolvedValueOnce(listResponse())
        .mockResolvedValue(
          jsonResponse(
            { error: { code: "read_receipt_notice_required", message: "no notice" } },
            409,
          ),
        ),
    );
    await userEvent.selectOptions(await screen.findByRole("combobox"), "direct");
    await userEvent.click(screen.getByRole("button", { name: "Salvar política" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "publicado e registrado há pelo menos 7 dias",
    );
  });

  it("pages forwards and back", async () => {
    const fetchMock = show(
      vi.fn().mockImplementation(async () => listResponse(undefined, "second")),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Próxima página" }));
    await waitFor(() => expect(String(fetchMock.mock.calls[1][0])).toContain("cursor=second"));
    await userEvent.click(await screen.findByRole("button", { name: "Página anterior" }));
    await waitFor(() => expect(String(fetchMock.mock.calls[2][0])).not.toContain("cursor"));
  });

  it("keeps a mode it has no name for instead of hiding it", async () => {
    show(
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: {
            policies: [policy("future", false)],
            modes: [...MODES, "future"],
            pagination: { next_cursor: null, has_more: false },
          },
        }),
      ),
    );
    expect(await screen.findByRole("combobox")).toHaveValue("future");
  });
});
