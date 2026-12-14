import { describe, expect, it } from "vitest";

import { buildMessageSnippet, splitHighlightSegments } from "./searchHighlight";

// Issue #1303: the highlight finds what the server found, so it ignores accents
// as well as case, and maps the match back onto the original characters.
describe("accent- and case-blind matching", () => {
  it.each(["João", "Joao", "joao", "joão", "JOAO", "JoAo"])("marks João for %s", (query) => {
    expect(splitHighlightSegments("Falei com o João hoje", query)).toEqual([
      { value: "Falei com o ", matched: false },
      { value: "João", matched: true },
      { value: " hoje", matched: false },
    ]);
  });

  it("marks an unaccented text for an accented query", () => {
    expect(splitHighlightSegments("o joao revisou", "JOÃO")).toEqual([
      { value: "o ", matched: false },
      { value: "joao", matched: true },
      { value: " revisou", matched: false },
    ]);
  });

  it("keeps the original characters of a decomposed accent", () => {
    const decomposed = "Reunia\u0303o geral"; // "Reunião" with a combining tilde
    expect(splitHighlightSegments(decomposed, "reuniao")).toEqual([
      { value: "Reunia\u0303o", matched: true },
      { value: " geral", matched: false },
    ]);
  });

  it("treats regex metacharacters in the query as text", () => {
    expect(splitHighlightSegments("custo (a+b)", "(A+B)")).toEqual([
      { value: "custo ", matched: false },
      { value: "(a+b)", matched: true },
    ]);
  });

  it("centres the snippet on the first accent-blind match", () => {
    const body = `${"x".repeat(200)} Relatório anual ${"y".repeat(200)}`;
    const snippet = buildMessageSnippet(body, "relatorio", 10);
    expect(snippet).toBe(`…${"x".repeat(9)} Relatório anual ${"y".repeat(3)}…`);
  });
});

describe("splitHighlightSegments", () => {
  it("returns the whole text unmatched when the query is empty", () => {
    expect(splitHighlightSegments("orion", "")).toEqual([{ value: "orion", matched: false }]);
    expect(splitHighlightSegments("orion", "   ")).toEqual([{ value: "orion", matched: false }]);
  });

  it("matches case-insensitively", () => {
    expect(splitHighlightSegments("Orion Rising", "ORION")).toEqual([
      { value: "Orion", matched: true },
      { value: " Rising", matched: false },
    ]);
  });

  it("finds multiple occurrences", () => {
    expect(splitHighlightSegments("orion and orion", "orion")).toEqual([
      { value: "orion", matched: true },
      { value: " and ", matched: false },
      { value: "orion", matched: true },
    ]);
  });

  it("preserves accented characters", () => {
    expect(splitHighlightSegments("uma ação importante", "ação")).toEqual([
      { value: "uma ", matched: false },
      { value: "ação", matched: true },
      { value: " importante", matched: false },
    ]);
  });

  it("treats regex-special-character queries as literal text", () => {
    expect(splitHighlightSegments("a+b=c", "a+b")).toEqual([
      { value: "a+b", matched: true },
      { value: "=c", matched: false },
    ]);
    expect(splitHighlightSegments("(abc) def", "(abc)")).toEqual([
      { value: "(abc)", matched: true },
      { value: " def", matched: false },
    ]);
    expect(splitHighlightSegments("a.b.c", ".")).toEqual([
      { value: "a", matched: false },
      { value: ".", matched: true },
      { value: "b", matched: false },
      { value: ".", matched: true },
      { value: "c", matched: false },
    ]);
    expect(splitHighlightSegments("a*b*c", "*")).toEqual([
      { value: "a", matched: false },
      { value: "*", matched: true },
      { value: "b", matched: false },
      { value: "*", matched: true },
      { value: "c", matched: false },
    ]);
  });

  it("never alters the original text content when segments are rejoined", () => {
    const text = "The (quick) a+b=c fox.jumps* ação Orion 42";
    const segments = splitHighlightSegments(text, "o");
    expect(segments.map((segment) => segment.value).join("")).toBe(text);
  });

  it("returns no match when the query is not present", () => {
    expect(splitHighlightSegments("hello world", "xyz")).toEqual([
      { value: "hello world", matched: false },
    ]);
  });
});

describe("buildMessageSnippet", () => {
  it("returns the original text untouched when it already fits", () => {
    expect(buildMessageSnippet("short message", "short")).toBe("short message");
  });

  it("truncates around the match with ellipses on both sides", () => {
    const text = "a".repeat(200) + "orion" + "b".repeat(200);
    const snippet = buildMessageSnippet(text, "orion", 20);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("orion");
  });

  it("falls back to a leading truncation when the query has no match", () => {
    const text = "x".repeat(500);
    const snippet = buildMessageSnippet(text, "not-present", 20);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.startsWith("…")).toBe(false);
  });
});
