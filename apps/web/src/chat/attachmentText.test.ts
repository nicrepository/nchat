import { describe, expect, it } from "vitest";

import {
  MAX_ROW_LENGTH,
  MAX_TEXT_ROWS,
  describeTextCut,
  describeTextSize,
  parseAttachmentText,
  searchTextRows,
  toTextBlocks,
} from "./attachmentText";

const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (text: string, truncated = false) => {
  const parsed = parseAttachmentText(bytes(text), truncated);
  if (!parsed) throw new Error("not text");
  return parsed;
};
const texts = (text: string, truncated = false) =>
  parse(text, truncated).rows.map((row) => row.text);

describe("parseAttachmentText", () => {
  it.each([
    ["Unix", "um\ndois"],
    ["Windows", "um\r\ndois"],
    ["old Mac", "um\rdois"],
    ["a final line break", "um\ndois\n"],
  ])("splits lines written with %s", (_name, text) => {
    expect(parse(text).rows).toEqual([
      { line: 1, text: "um", continued: false },
      { line: 2, text: "dois", continued: false },
    ]);
  });

  it("keeps blank lines, spaces and tabs as they are", () => {
    expect(texts("a\n\n\t  b  ")).toEqual(["a", "", "\t  b  "]);
  });

  it("keeps markup and script as the characters they are", () => {
    const hostile = `<script>alert(1)</script><img src=x onerror="alert(2)">`;
    expect(texts(hostile)).toEqual([hostile]);
  });

  it("reads UTF-8, with or without its mark", () => {
    expect(texts("﻿ação 🚀")).toEqual(["ação 🚀"]);
  });

  it("reads the older files that Windows wrote in its own encoding", () => {
    const windows = Uint8Array.from([0x61, 0xe7, 0xe3, 0x6f]);
    expect(parseAttachmentText(windows, false)?.rows[0].text).toBe("ação");
  });

  it.each([
    ["UTF-16", Uint8Array.from([0xff, 0xfe, 0x61, 0x00])],
    ["binary", Uint8Array.from([0x61, 0x00, 0x62])],
  ])("refuses %s instead of showing it scrambled", (_name, content) => {
    expect(parseAttachmentText(content, false)).toBeNull();
  });

  it("drops the line that the limit cut in half", () => {
    expect(texts("inteira\noutra\nmeta", true)).toEqual(["inteira", "outra"]);
  });

  it("keeps the only line there is, and never half a character", () => {
    const cut = bytes("só uma linha é").slice(0, -1);
    expect(parseAttachmentText(cut, true)?.rows).toEqual([
      { line: 1, text: "só uma linha ", continued: false },
    ]);
  });

  it("stops at the line limit and says so", () => {
    const parsed = parse("a\n".repeat(MAX_TEXT_ROWS + 10));
    expect(parsed.rows).toHaveLength(MAX_TEXT_ROWS);
    expect(parsed.truncated).toBe(true);
    expect(parse("a\n".repeat(MAX_TEXT_ROWS)).truncated).toBe(false);
  });

  it("breaks a very long line into rows of the same line", () => {
    const parsed = parse(`${"x".repeat(MAX_ROW_LENGTH)}fim\ndois`);
    expect(parsed.rows.map(({ line, continued }) => [line, continued])).toEqual([
      [1, false],
      [1, true],
      [2, false],
    ]);
    expect(parsed.rows[1].text).toBe("fim");
  });

  it("does not split a character between two rows", () => {
    const text = `${"x".repeat(MAX_ROW_LENGTH - 1)}🚀fim`;
    const rows = texts(text);
    expect(rows.join("")).toBe(text);
    expect(rows[1]).toBe("🚀fim");
  });

  it.each(["", "  \n\n \t"])("has no rows when there is nothing to read in %j", (text) => {
    expect(parse(text).rows).toEqual([]);
  });
});

describe("toTextBlocks", () => {
  it("groups the rows, keeping where each group starts", () => {
    const { rows } = parse("curta\n".repeat(250));
    const blocks = toTextBlocks(rows);
    expect(blocks.map(({ start, rows: block }) => [start, block.length])).toEqual([
      [0, 100],
      [100, 100],
      [200, 50],
    ]);
    expect(blocks.flatMap((block) => block.rows)).toEqual(rows);
  });

  it("makes smaller groups of long lines, and expects them to be taller", () => {
    const blocks = toTextBlocks(parse("x".repeat(MAX_ROW_LENGTH * 9)).rows);
    expect(blocks.map((block) => block.rows.length)).toEqual([4, 4, 1]);
    expect(blocks[2].wrappedRows).toBeGreaterThan(50);
    expect(toTextBlocks([])).toEqual([]);
  });
});

describe("searchTextRows", () => {
  const { rows } = parse("Erro ao abrir\nok\nERRO: erro de conexão");

  it("finds every occurrence, ignoring case and accents", () => {
    expect(searchTextRows(rows)("erro")).toEqual([
      { page: 1, row: 0, nth: 0 },
      { page: 3, row: 2, nth: 0 },
      { page: 3, row: 2, nth: 1 },
    ]);
    expect(searchTextRows(rows)("conexao")).toEqual([{ page: 3, row: 2, nth: 0 }]);
  });

  it.each(["", "   ", "nada"])("finds nothing for %j", (query) => {
    expect(searchTextRows(rows)(query)).toEqual([]);
  });
});

describe("what the reader is told", () => {
  it("counts lines, and not the rows a long one takes", () => {
    expect(describeTextSize(parse("um"))).toBe("1 linha");
    expect(describeTextSize(parse(`${"x".repeat(MAX_ROW_LENGTH + 1)}\n`.repeat(1200)))).toBe(
      "1.200 linhas",
    );
  });

  it("says where the text stops", () => {
    expect(describeTextCut(parse("um\ndois"))).toBeNull();
    expect(describeTextCut(parse("um\ndois\ntr", true))).toBe("Mostrando as 2 primeiras linhas.");
    expect(describeTextCut(parse("x".repeat(9), true))).toBe("Mostrando o começo do arquivo.");
  });
});
