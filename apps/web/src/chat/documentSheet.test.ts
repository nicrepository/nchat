import { describe, expect, it } from "vitest";

import {
  cellAddress,
  columnWidths,
  describeSheetCut,
  describeSheetSize,
  hasHeadingRow,
  isNumericCell,
  moveCell,
  parseDocumentSheet,
  scrollToShow,
  searchDocumentSheets,
  type DocumentSheet,
} from "./documentSheet";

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

describe("parseDocumentSheet", () => {
  const valid = {
    sheets: ["Resumo", "Janeiro"],
    sourceSheets: 3,
    columns: ["A", "B"],
    rows: [["a", "b"], [], ["c"]],
    truncatedRows: true,
    truncatedColumns: false,
    totalRowsRead: 3,
  };

  it("reads what the server sends", () => {
    expect(parseDocumentSheet(valid)).toEqual({
      columns: ["A", "B"],
      rows: [["a", "b"], [], ["c"]],
      names: ["Resumo", "Janeiro"],
      sourceSheets: 3,
      truncatedRows: true,
      truncatedColumns: false,
      truncatedCells: false,
      unreadable: false,
    });
  });

  it("reads a preview stored before the tabs existed", () => {
    const stored = { ...valid, sheets: undefined, sourceSheets: undefined };
    expect(parseDocumentSheet(stored)).toMatchObject({ names: [], sourceSheets: 0 });
  });

  it.each([
    ["nothing", null],
    ["text", "[]"],
    ["no columns", { ...valid, columns: undefined }],
    ["a column that is not text", { ...valid, columns: ["A", 2] }],
    ["too many columns", { ...valid, columns: Array(101).fill("A") }],
    ["rows that are not a list", { ...valid, rows: {} }],
    ["too many rows", { ...valid, rows: Array(5001).fill([]) }],
    ["a row wider than the columns", { ...valid, rows: [["a", "b", "c"]] }],
    ["a cell that is not text", { ...valid, rows: [["a", { html: "<b>" }]] }],
    ["too many tabs", { ...valid, sheets: Array(21).fill("x") }],
  ])("refuses %s", (_, payload) => {
    expect(parseDocumentSheet(payload)).toBeNull();
  });
});

describe("isNumericCell", () => {
  it.each(["12", "-1.234,50", "R$ 10,00", "-R$ 3", "12,5%", "3,00 €", "(200)", "$5"])(
    "%s is a number",
    (text) => expect(isNumericCell(text)).toBe(true),
  );
  it.each(["", "Ana", "30/12/2026", "12 meses", "1a", "-"])("%s is not", (text) =>
    expect(isNumericCell(text)).toBe(false),
  );
});

describe("hasHeadingRow", () => {
  it("finds the names of the columns", () => {
    expect(
      hasHeadingRow(
        sheet([
          ["Nome", "Valor"],
          ["Ana", "10"],
        ]),
      ),
    ).toBe(true);
  });

  it.each([
    ["one row", [["Nome", "Valor"]]],
    ["one column", [["Nome"], ["Ana"]]],
    ["a title over the table", [["Vendas"], ["Nome", "Valor"]]],
    [
      "a gap",
      [
        ["Nome", " "],
        ["Ana", "10"],
      ],
    ],
    [
      "a number",
      [
        ["Nome", "2026"],
        ["Ana", "10"],
      ],
    ],
    [
      "the same name twice",
      [
        ["Valor", "Valor"],
        ["1", "2"],
      ],
    ],
    [
      "a paragraph",
      [
        ["Nome", "x".repeat(61)],
        ["Ana", "10"],
      ],
    ],
  ])("does not take %s for it", (_, rows) => {
    expect(hasHeadingRow(sheet(rows))).toBe(false);
  });
});

it("gives each column the width of its longest text, within reason", () => {
  const [narrow, fitted, wide] = columnWidths(
    sheet([["1", "x".repeat(20), "x".repeat(900)], ["2"]]),
  );
  expect(narrow).toBe(72);
  expect(fitted).toBeCloseTo(180.8);
  expect(wide).toBe(320);
});

describe("moveCell", () => {
  const table = sheet(Array.from({ length: 50 }, () => ["a", "b", "c"]));
  const press = (key: string, from: [number, number], modifiers: Partial<KeyboardEvent> = {}) => {
    const event = { key, ctrlKey: false, metaKey: false, altKey: false, ...modifiers };
    const next = moveCell(event, { row: from[0], column: from[1] }, table, 10);
    return next && [next.row, next.column];
  };

  it.each([
    ["ArrowUp", [5, 1], [4, 1]],
    ["ArrowDown", [5, 1], [6, 1]],
    ["ArrowLeft", [5, 1], [5, 0]],
    ["ArrowRight", [5, 1], [5, 2]],
    ["PageUp", [15, 1], [5, 1]],
    ["PageDown", [15, 1], [25, 1]],
    ["Home", [5, 2], [5, 0]],
    ["End", [5, 0], [5, 2]],
  ] as const)("%s", (key, from, to) => {
    expect(press(key, [...from])).toEqual(to);
  });

  it("stays inside the sheet", () => {
    expect(press("ArrowUp", [0, 0])).toEqual([0, 0]);
    expect(press("ArrowLeft", [0, 0])).toEqual([0, 0]);
    expect(press("PageDown", [45, 2])).toEqual([49, 2]);
    expect(press("ArrowRight", [49, 2])).toEqual([49, 2]);
  });

  it("goes to the ends with Ctrl or Cmd", () => {
    expect(press("Home", [5, 2], { ctrlKey: true })).toEqual([0, 0]);
    expect(press("End", [5, 0], { metaKey: true })).toEqual([49, 2]);
  });

  it("leaves the other keys alone", () => {
    expect(press("a", [0, 0])).toBeNull();
    expect(press("ArrowDown", [0, 0], { altKey: true })).toBeNull();
    expect(press("ArrowDown", [0, 0], { ctrlKey: true })).toBeNull();
  });
});

it("scrolls no more than it takes to show a cell", () => {
  const show = (start: number, end: number) => scrollToShow(100, 300, 56, { start, end });
  expect(show(200, 228)).toBe(100);
  expect(show(156, 184)).toBe(100);
  expect(show(140, 168)).toBe(84);
  expect(show(390, 418)).toBe(118);
});

describe("searchDocumentSheets", () => {
  const search = searchDocumentSheets([
    sheet([
      ["Nome", "Cidade"],
      ["João", "São Paulo"],
    ]),
    sheet([[], ["joao@exemplo.com", "", "João e JOÃO"]]),
  ]);

  it("finds each cell once, in every tab, whatever the case and the accents", () => {
    expect(search("joao")).toEqual([
      { page: 1, row: 1, column: 0 },
      { page: 2, row: 1, column: 0 },
      { page: 2, row: 1, column: 2 },
    ]);
  });

  it("does not join the text of two cells", () => {
    expect(search("João São")).toEqual([]);
    expect(search("  ")).toEqual([]);
  });

  it("treats the query as text, and not as a pattern", () => {
    expect(search(".*")).toEqual([]);
    expect(search("exemplo.com")).toHaveLength(1);
  });

  it("answers within a keystroke over the largest workbook", () => {
    const full = sheet(
      Array.from({ length: 5000 }, (_, row) =>
        Array.from({ length: 100 }, (_, column) => `v${row}-${column}`),
      ),
    );
    const started = performance.now();
    const matches = searchDocumentSheets([full, full, full, full])("4999-99");
    expect(matches).toHaveLength(4);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("what is said about the sheet", () => {
  const table = sheet([["a", "b"]]);

  it("counts what is shown", () => {
    expect(describeSheetSize(table)).toBe("1 linha e 2 colunas");
    expect(describeSheetSize(sheet(Array(1234).fill(["a"])))).toBe("1.234 linhas e 1 coluna");
  });

  it("says what was cut, and nothing when it is all there", () => {
    expect(describeSheetCut(table)).toBeNull();
    expect(describeSheetCut({ ...table, truncatedRows: true })).toBe("Mostrando a primeira linha.");
    expect(describeSheetCut({ ...table, truncatedColumns: true })).toBe(
      "Mostrando as 2 primeiras colunas.",
    );
    expect(
      describeSheetCut({
        ...sheet(Array(5000).fill(["a", "b"])),
        truncatedRows: true,
        truncatedColumns: true,
        truncatedCells: true,
      }),
    ).toBe(
      "Mostrando as 5.000 primeiras linhas e as 2 primeiras colunas. Os textos mais longos foram cortados.",
    );
  });

  it("names a cell as a spreadsheet does", () => {
    expect(cellAddress(table, { row: 3, column: 1 })).toBe("B4");
  });
});
