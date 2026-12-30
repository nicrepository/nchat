import { describe, expect, it } from "vitest";

import {
  findInDocument,
  hasDocumentText,
  indexDocumentText,
  matchPosition,
  parseDocumentText,
  type DocumentText,
} from "./documentText";

const run = (t: string, b = [1000, 2000, 4000, 200], j?: boolean) => ({
  t,
  b,
  ...(j === undefined ? {} : { j }),
});

const payload = (pages: unknown, sourcePages: unknown = 9, version: unknown = 1) => ({
  version,
  sourcePages,
  pages,
});

function parsed(pages: unknown): DocumentText {
  const text = parseDocumentText(payload(pages));
  if (!text) throw new Error("the payload should be valid");
  return text;
}

function search(text: DocumentText, query: string) {
  return findInDocument(text, indexDocumentText(text), query);
}

/** The matched text itself, piece by piece. */
function found(text: DocumentText, query: string) {
  return search(text, query).map(({ page, parts }) => [
    page,
    ...parts.map(({ run: index, start, end }) =>
      text.pages[page - 1][index].text.slice(start, end),
    ),
  ]);
}

describe("parseDocumentText", () => {
  it("places runs in percentages and keeps what separates them", () => {
    const text = parsed([[[run("contra"), run("to", [100, 200, 300, 400], true), run("fim")]], []]);
    expect(text.sourcePages).toBe(9);
    expect(text.pages[0].map(({ separator }) => separator)).toEqual(["", " ", "\n"]);
    expect(text.pages[0][1]).toMatchObject({ left: 1, top: 2, width: 3, height: 4 });
    expect(hasDocumentText(text)).toBe(true);
    expect(hasDocumentText(parsed([[], []]))).toBe(false);
  });

  it.each([
    ["nothing", null],
    ["text", "version 1"],
    ["another version", payload([], 0, 2)],
    ["no pages", payload(undefined)],
    ["fewer source pages than pages", payload([[], []], 1)],
    ["a fractional page count", payload([[]], 1.5)],
    [
      "too many pages",
      payload(
        Array.from({ length: 1001 }, () => []),
        2000,
      ),
    ],
    ["a page that is not a list", payload([{}])],
    ["a line that is not a list", payload([["line"]])],
    ["a run without text", payload([[[run("")]]])],
    ["a run that is not an object", payload([[[null]]])],
    ["a box outside the page", payload([[[run("a", [0, 0, 10_001, 1])]]])],
    ["a negative box", payload([[[run("a", [-1, 0, 1, 1])]]])],
    ["a box with three sides", payload([[[run("a", [0, 0, 1])]]])],
    ["a join that is not a boolean", payload([[[{ ...run("a"), j: "yes" }]]])],
  ])("refuses %s", (_, value) => {
    expect(parseDocumentText(value)).toBeNull();
  });
});

describe("findInDocument", () => {
  const text = parsed([
    [
      [run("Prestação de serviço")],
      [run("O contra"), run("to", undefined, true), run("começa")],
      [run("serviço e SERVICO")],
    ],
    [],
    [[run("(serviço).*")]],
  ]);

  it("ignores case and accents, in reading order over every page", () => {
    expect(found(text, "SERVICO")).toEqual([
      [1, "serviço"],
      [1, "serviço"],
      [1, "SERVICO"],
      [3, "serviço"],
    ]);
  });

  it("finds across a hyphenated word, runs and lines", () => {
    expect(found(text, "contrato")).toEqual([[1, "contra", "to"]]);
    expect(found(text, "contrato  começa")).toEqual([[1, "contra", "to", "começa"]]);
    expect(found(text, "de serviço o contra")).toEqual([[1, "de serviço", "O contra"]]);
  });

  it("takes the query literally, and an empty one finds nothing", () => {
    expect(found(text, "(serviço).*")).toEqual([[3, "(serviço).*"]]);
    expect(search(text, ".")).toHaveLength(1);
    expect(search(text, "   ")).toEqual([]);
    expect(search(text, "ausente")).toEqual([]);
  });

  it("does not join the end of a page to the next one", () => {
    expect(search(parsed([[[run("fim")]], [[run("começo")]]]), "fim começo")).toEqual([]);
  });

  it("knows where a match begins on its page", () => {
    const [match] = search(text, "serviço");
    // 13 of the 20 characters of a run that starts at 10% and is 40% wide.
    expect(matchPosition(text, match)).toEqual({ left: 10 + (40 * 13) / 20, top: 20 });
  });
});
