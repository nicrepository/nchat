import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DocumentSheetReader } from "./DocumentSheetReader";
import type { DocumentSheet } from "./documentSheet";
import type { DocumentPreviewManifest } from "./filesApi";

const fetchSheet = vi.hoisted(() => vi.fn());

vi.mock("./filesApi", async (importActual) => ({
  ...(await importActual<typeof import("./filesApi")>()),
  fetchDocumentPreviewSheet: (...args: unknown[]) => fetchSheet(...args),
}));

function sheet(rows: string[][], overrides: Partial<DocumentSheet> = {}): DocumentSheet {
  const width = Math.max(0, ...rows.map((row) => row.length));
  return {
    columns: Array.from({ length: width }, (_, index) => String.fromCharCode(65 + index)),
    rows,
    truncatedRows: false,
    truncatedColumns: false,
    truncatedCells: false,
    unreadable: false,
    names: [],
    sourceSheets: 0,
    ...overrides,
  };
}

function manifest(pageCount: number): DocumentPreviewManifest {
  return {
    attachmentId: "att-1",
    kind: "sheets",
    pageCount,
    labels: Array.from({ length: pageCount }, (_, index) => `Planilha ${index + 1}`),
  };
}

const people = sheet([
  ["Nome", "Valor"],
  ["Ana", "10"],
  ["João", "20", ""],
]);
people.columns = ["A", "B", "C"];
people.rows[0].push("Nota");

const workbook = [
  { ...people, names: ["Resumo", "Janeiro", "Vazia"], sourceSheets: 3 },
  sheet([["Produto"], ["João-de-barro"]]),
  sheet([]),
];

const serve = (sheets: readonly DocumentSheet[]) =>
  fetchSheet.mockImplementation((_: string, page: number) => Promise.resolve(sheets[page - 1]));

const activeCell = () => {
  const id = screen.getByRole("grid").getAttribute("aria-activedescendant");
  return id && document.getElementById(id)?.textContent;
};

beforeEach(() => {
  fetchSheet.mockReset();
  serve([people]);
  // jsdom has no layout: this is the room the grid would have.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
});

afterEach(() => vi.restoreAllMocks());

it.each([
  [{}, "Esta aba está vazia."],
  [{ unreadable: true }, "Não foi possível ler esta aba. Baixe o arquivo para abri-la."],
  // The tabs before it can take all the room there is.
  [
    { truncatedRows: true },
    "O conteúdo desta aba não coube na visualização. Baixe o arquivo para vê-lo.",
  ],
])("says why there is no grid: %o", async (overrides, message) => {
  serve([sheet([], overrides)]);
  render(<DocumentSheetReader manifest={manifest(1)} />);
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText(/Mostrando/)).not.toBeInTheDocument();
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
});

describe("one sheet", () => {
  it("is a read-only grid with letters, numbers and the size of the file", async () => {
    render(<DocumentSheetReader manifest={manifest(1)} />);

    const grid = await screen.findByRole("grid", { name: "Planilha 1" });
    expect(grid).toHaveAttribute("aria-readonly", "true");
    expect(grid).toHaveAttribute("aria-rowcount", "4");
    expect(within(grid).getByRole("columnheader", { name: "B" })).toBeInTheDocument();
    expect(within(grid).getByRole("rowheader", { name: "3" })).toBeInTheDocument();
    expect(within(grid).getByRole("gridcell", { name: "João" })).toBeInTheDocument();
    expect(screen.getByText("3 linhas e 3 colunas")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("shows markup and formulas as the text they are", async () => {
    const hostile = ["<img src=x onerror=alert(1)>", "=HYPERLINK(A1)", "javascript:alert(1)"];
    serve([sheet([hostile])]);
    const { container } = render(<DocumentSheetReader manifest={manifest(1)} />);

    for (const text of hostile) {
      expect(await screen.findByRole("gridcell", { name: text })).toBeInTheDocument();
    }
    expect(container.querySelector("img, a, script")).toBeNull();
  });

  it("moves with the keyboard, and shows all of the active cell", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(1)} />);
    const grid = await screen.findByRole("grid");
    const bar = screen.getByRole("group", { name: "Célula selecionada" });
    expect(bar).toHaveTextContent("A1Nome");

    grid.focus();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowRight}");
    expect(activeCell()).toBe("20");
    expect(bar).toHaveTextContent("B320");
    await user.keyboard("{Control>}{Home}{/Control}");
    expect(activeCell()).toBe("Nome");

    await user.click(within(grid).getByRole("gridcell", { name: "Ana" }));
    expect(bar).toHaveTextContent("A2Ana");
    await user.click(within(grid).getByRole("rowheader", { name: "3" }));
    expect(bar).toHaveTextContent("A2Ana");
  });

  it("copies the active cell, unless the reader selected some text", async () => {
    render(<DocumentSheetReader manifest={manifest(1)} />);
    const grid = await screen.findByRole("grid");
    const setData = vi.fn();

    fireEvent.copy(grid, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "Nome");

    setData.mockClear();
    window.getSelection()?.selectAllChildren(within(grid).getByRole("gridcell", { name: "Ana" }));
    fireEvent.copy(grid, { clipboardData: { setData } });
    expect(setData).not.toHaveBeenCalled();
    window.getSelection()?.removeAllRanges();
  });

  it("zooms with the buttons and the keyboard, within bounds", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(1)} />);
    const row = (await screen.findByRole("gridcell", { name: "Ana" })).parentElement!;
    expect(row).toHaveStyle({ height: "28px" });

    await user.click(screen.getByRole("button", { name: "Aumentar zoom" }));
    expect(screen.getByRole("button", { name: /^Zoom em 125%/ })).toBeInTheDocument();
    expect(row).toHaveStyle({ height: "35px" });
    await user.keyboard("+++++");
    expect(screen.getByRole("button", { name: "Aumentar zoom" })).toBeDisabled();
    await user.keyboard("0-----");
    expect(screen.getByRole("button", { name: "Reduzir zoom" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /^Zoom em 50%/ }));
    expect(screen.getByRole("button", { name: /^Zoom em 100%/ })).toBeInTheDocument();
  });

  it("says what was cut and where to find it", async () => {
    serve([{ ...people, truncatedRows: true, truncatedCells: true }]);
    render(<DocumentSheetReader manifest={manifest(1)} />);

    expect(
      await screen.findByText(
        "Mostrando as 3 primeiras linhas. Os textos mais longos foram cortados. Baixe o arquivo para ver o restante.",
      ),
    ).toBeInTheDocument();
  });

  it("offers to try again when it does not load", async () => {
    const user = userEvent.setup();
    fetchSheet.mockRejectedValueOnce(new Error("503"));
    render(<DocumentSheetReader manifest={manifest(1)} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("esta planilha");
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(await screen.findByRole("grid")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("a workbook", () => {
  beforeEach(() => void serve(workbook));

  it("loads a tab when it is opened, once", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(3)} />);
    const tab = await screen.findByRole("tab", { name: "Janeiro" });
    expect(screen.getByRole("tab", { name: "Resumo" })).toHaveAttribute("aria-selected", "true");
    expect(fetchSheet).toHaveBeenCalledTimes(1);

    await user.click(tab);
    expect(await screen.findByRole("gridcell", { name: "Produto" })).toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Janeiro" })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Resumo" }));
    await user.click(tab);
    expect(fetchSheet).toHaveBeenCalledTimes(2);
  });

  it("finds each tab where it was left", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(3)} />);
    await user.click(await screen.findByRole("gridcell", { name: "20" }));
    screen.getByRole("grid").scrollTop = 40;

    await user.click(screen.getByRole("tab", { name: "Janeiro" }));
    expect(await screen.findByRole("grid", { name: "Janeiro" })).toBeInTheDocument();
    expect(activeCell()).toBe("Produto");
    await user.click(screen.getByRole("tab", { name: "Resumo" }));
    expect(activeCell()).toBe("20");
  });

  it("moves between the tabs with the arrows, Home and End", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(3)} />);
    (await screen.findByRole("tab", { name: "Resumo" })).focus();

    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Janeiro" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(await screen.findByText("Esta aba está vazia.")).toBeInTheDocument();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Resumo" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}{Home}{Control>}{ArrowRight}{/Control}a");
    expect(screen.getByRole("tab", { name: "Resumo" })).toHaveAttribute("aria-selected", "true");
  });

  it("searches every tab, and opens the one with the result", async () => {
    const user = userEvent.setup();
    render(<DocumentSheetReader manifest={manifest(3)} />);
    await screen.findByRole("grid");

    await user.keyboard("{Control>}f{/Control}");
    await user.keyboard("joao");
    const search = screen.getByRole("search");
    expect(await within(search).findByText("1 de 2")).toBeInTheDocument();
    expect(within(search).getByText(", aba Resumo, célula A3")).toBeInTheDocument();
    expect(activeCell()).toBe("João");
    expect(document.querySelectorAll(".sheet-grid__match")).toHaveLength(1);

    await user.keyboard("{Enter}");
    expect(await screen.findByRole("grid", { name: "Janeiro" })).toBeInTheDocument();
    expect(activeCell()).toBe("João-de-barro");
    expect(fetchSheet).toHaveBeenCalledTimes(3);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(document.querySelector(".sheet-grid__match")).toBeNull();
  });

  it("keeps the sheet when another tab does not load for the search", async () => {
    const user = userEvent.setup();
    fetchSheet.mockImplementation((_: string, page: number) =>
      page === 2 ? Promise.reject(new Error("503")) : Promise.resolve(workbook[page - 1]),
    );
    render(<DocumentSheetReader manifest={manifest(3)} />);
    await user.click(await screen.findByRole("button", { name: "Pesquisar no documento" }));
    await waitFor(() =>
      expect(screen.getByText(/Não foi possível carregar o texto/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("grid", { name: "Resumo" })).toBeInTheDocument();

    serve(workbook);
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    await user.type(screen.getByRole("textbox"), "produto");
    expect(await screen.findByText("1 de 1")).toBeInTheDocument();
  });

  it("tells an unreadable tab from an empty one, and says which are missing", async () => {
    const user = userEvent.setup();
    serve([
      { ...workbook[0], names: ["Resumo", "Quebrada"], sourceSheets: 30 },
      sheet([], { unreadable: true }),
    ]);
    render(<DocumentSheetReader manifest={manifest(2)} />);
    expect(
      await screen.findByText(
        "Esta visualização tem as 2 primeiras abas de 30. Baixe o arquivo para ver o restante.",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Quebrada" }));
    expect(await screen.findByText(/Não foi possível ler esta aba/)).toBeInTheDocument();
  });

  it("falls back to generic names when the file does not name every tab", async () => {
    serve([people, people]);
    render(<DocumentSheetReader manifest={manifest(2)} />);
    expect(await screen.findByRole("grid")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Planilha 2" })).toBeInTheDocument();
  });
});
