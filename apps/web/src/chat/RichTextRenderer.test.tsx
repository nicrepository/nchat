/**
 * RichTextRenderer unit tests — RF-11
 *
 * Covers: bold, italic, inline code, code block, unordered list, ordered list,
 * XSS resistance, and plain text pass-through.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RichTextRenderer from "./RichTextRenderer";

describe("RichTextRenderer", () => {
  it("renders bold text correctly", () => {
    const { container } = render(<RichTextRenderer text="Hello **world**!" />);
    const strong = container.querySelector("strong");
    expect(strong).not.toBeNull();
    expect(strong?.textContent).toBe("world");
    expect(screen.getByText("world")).toBeInTheDocument();
  });

  it("renders italic text correctly", () => {
    const { container } = render(<RichTextRenderer text="Hello *world*!" />);
    const em = container.querySelector("em");
    expect(em).not.toBeNull();
    expect(em?.textContent).toBe("world");
  });

  it("renders canonical bold+italic with both marks", () => {
    const { container } = render(<RichTextRenderer text="***world***" bodyFormat="v2" />);
    expect(container.querySelector("strong > em")?.textContent).toBe("world");
  });

  it("renders a v3 mention as highlighted text without creating a link", () => {
    const { container } = render(
      <RichTextRenderer
        text="Oi @[Ana](mention:user:11111111-1111-1111-1111-111111111111)"
        bodyFormat="v3"
      />,
    );
    const mention = container.querySelector(".rtr-mention");
    expect(mention).toHaveTextContent("@Ana");
    expect(mention).toHaveAttribute("data-mention-type", "user");
    expect(mention).toHaveAttribute("data-mention-id", "11111111-1111-1111-1111-111111111111");
    expect(container.querySelector("a")).toBeNull();
  });

  it("keeps escaped literal mention syntax as text in v3", () => {
    const { container } = render(
      <RichTextRenderer text={String.raw`\@\[Ana\]\(mention:user:fake\)`} bodyFormat="v3" />,
    );
    expect(container.textContent).toBe("@[Ana](mention:user:fake)");
    expect(container.querySelector(".rtr-mention")).toBeNull();
  });

  describe("mention click affordance (issue #795)", () => {
    const ANA_ID = "11111111-1111-1111-1111-111111111111";
    const mentionText = `Oi @[Ana](mention:user:${ANA_ID})`;

    it("renders a user mention as an accessible, clickable control when opted in", () => {
      const onMentionClick = vi.fn();
      render(
        <RichTextRenderer
          text={mentionText}
          bodyFormat="v3"
          mention={{ currentUserId: "me", onMentionClick }}
        />,
      );
      const mention = screen.getByRole("button", { name: "Abrir conversa com Ana" });
      expect(mention).toHaveAttribute("data-mention-clickable", "true");
      expect(mention).toHaveAttribute("tabIndex", "0");

      fireEvent.click(mention);
      expect(onMentionClick).toHaveBeenCalledWith("user", ANA_ID);
    });

    it("activates on Enter and Space", () => {
      const onMentionClick = vi.fn();
      render(
        <RichTextRenderer
          text={mentionText}
          bodyFormat="v3"
          mention={{ currentUserId: "me", onMentionClick }}
        />,
      );
      const mention = screen.getByRole("button", { name: "Abrir conversa com Ana" });

      fireEvent.keyDown(mention, { key: "Enter" });
      fireEvent.keyDown(mention, { key: " " });
      expect(onMentionClick).toHaveBeenCalledTimes(2);
      expect(onMentionClick).toHaveBeenNthCalledWith(1, "user", ANA_ID);
      expect(onMentionClick).toHaveBeenNthCalledWith(2, "user", ANA_ID);
    });

    it("marks a mention busy while its DM is resolving, and only that mention", () => {
      // The renderer is handed a read-only port and asks it about one person
      // (issue #895). It is never handed the set of everyone pending, which is
      // what made every message holding a mention re-render whenever anybody
      // anywhere was being resolved.
      const onMentionClick = vi.fn();
      const asked: string[] = [];
      const pendingSource = {
        isPending: (recipientId: string) => {
          asked.push(recipientId);
          return recipientId === ANA_ID;
        },
        subscribePending: () => () => {},
      };
      render(
        <RichTextRenderer
          text={mentionText}
          bodyFormat="v3"
          mention={{ currentUserId: "me", onMentionClick, pendingSource }}
        />,
      );
      expect(screen.getByRole("button", { name: "Abrir conversa com Ana" })).toHaveAttribute(
        "aria-busy",
        "true",
      );
      // Asked about the person it names and nobody else.
      expect(new Set(asked)).toEqual(new Set([ANA_ID]));
    });

    it("renders a mention of the reader themself as plain, inert text", () => {
      const onMentionClick = vi.fn();
      const { container } = render(
        <RichTextRenderer
          text={mentionText}
          bodyFormat="v3"
          mention={{ currentUserId: ANA_ID, onMentionClick }}
        />,
      );
      const mention = container.querySelector(".rtr-mention");
      expect(mention).not.toHaveAttribute("role");
      expect(mention).not.toHaveAttribute("data-mention-clickable");
      expect(screen.queryByRole("button", { name: /Abrir conversa/ })).toBeNull();
    });

    it("renders an @all mention as plain, inert text even when opted in", () => {
      const onMentionClick = vi.fn();
      const { container } = render(
        <RichTextRenderer
          text="Oi @[all](mention:all:00000000-0000-0000-0000-000000000000)"
          bodyFormat="v3"
          mention={{ currentUserId: "me", onMentionClick }}
        />,
      );
      const mention = container.querySelector(".rtr-mention");
      expect(mention).not.toHaveAttribute("role");
      expect(mention).not.toHaveAttribute("data-mention-clickable");
    });

    it("renders a plain mention when the caller does not opt in", () => {
      const { container } = render(<RichTextRenderer text={mentionText} bodyFormat="v3" />);
      const mention = container.querySelector(".rtr-mention");
      expect(mention).not.toHaveAttribute("role");
      expect(mention).not.toHaveAttribute("data-mention-clickable");
      expect(mention).toHaveTextContent("@Ana");
    });
  });

  it.each([
    [String.raw`\*nao italico\*`, "*nao italico*"],
    [String.raw`\*\*nao bold\*\*`, "**nao bold**"],
    [String.raw`\`nao codigo\``, "`nao codigo`"],
    [String.raw`\`\`\``, "```"],
    [String.raw`\- nao lista`, "- nao lista"],
    [String.raw`1\. nao ordenada`, "1. nao ordenada"],
    [String.raw`barra\\literal`, String.raw`barra\literal`],
    [String.raw`\_literal\_`, "_literal_"],
  ])("renders escaped marker text literally: %s", (stored, visible) => {
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v2" />);
    expect(container.textContent).toBe(visible);
    expect(container.querySelector("strong, em, code, pre, ul, ol")).toBeNull();
  });

  it.each([
    [String.raw`regex /\*/`, String.raw`regex /\*/`],
    [String.raw`literal \_ underscore`, String.raw`literal \_ underscore`],
    [String.raw`version 1\.2`, String.raw`version 1\.2`],
    [String.raw`double \\ slash`, String.raw`double \\ slash`],
  ])("preserves legacy v1 backslashes exactly: %s", (stored, visible) => {
    const { container } = render(<RichTextRenderer text={stored} bodyFormat="v1" />);
    expect(container.textContent).toBe(visible);
  });

  it("preserves regex source inside a legacy fenced code block", () => {
    const text = "```\n" + String.raw`const stars = /\*/g;` + "\n```";
    const { container } = render(<RichTextRenderer text={text} bodyFormat="v1" />);
    expect(container.querySelector("pre")?.textContent).toBe(String.raw`const stars = /\*/g;`);
  });

  it("keeps v1 backslashes while applying the legacy marker grammar", () => {
    const { container } = render(
      <RichTextRenderer text={String.raw`\*legacy\*`} bodyFormat="v1" />,
    );
    expect(container.querySelector("em")?.textContent).toBe("legacy\\");
    expect(container.textContent).toBe("\\legacy\\");
  });

  it("keeps legacy indented lines as text instead of nested lists", () => {
    const { container } = render(
      <RichTextRenderer text={"before\n  - indented legacy text"} bodyFormat="v1" />,
    );
    expect(container.querySelector("ul, ol")).toBeNull();
    expect(container.textContent).toContain("  - indented legacy text");
  });

  it("renders inline code correctly", () => {
    const { container } = render(<RichTextRenderer text="Run `npm install` now" />);
    const code = container.querySelector("code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe("npm install");
    expect(code?.className).toContain("rtr-inline-code");
  });

  it("renders a fenced code block correctly", () => {
    const text = "```js\nconsole.log('hello');\n```";
    const { container } = render(<RichTextRenderer text={text} />);
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.className).toContain("rtr-code-block");
    expect(pre?.textContent).toContain("console.log");
  });

  it("renders unordered list correctly", () => {
    const text = "- apple\n- banana\n- cherry";
    const { container } = render(<RichTextRenderer text={text} />);
    const ul = container.querySelector("ul");
    expect(ul).not.toBeNull();
    expect(ul?.className).toContain("rtr-list");
    const items = ul?.querySelectorAll("li");
    expect(items?.length).toBe(3);
    expect(items?.[0].textContent).toBe("apple");
    expect(items?.[1].textContent).toBe("banana");
    expect(items?.[2].textContent).toBe("cherry");
  });

  it("renders ordered list correctly", () => {
    const text = "1. first\n2. second\n3. third";
    const { container } = render(<RichTextRenderer text={text} />);
    const ol = container.querySelector("ol");
    expect(ol).not.toBeNull();
    expect(ol?.className).toContain("rtr-list");
    const items = ol?.querySelectorAll("li");
    expect(items?.length).toBe(3);
    expect(items?.[0].textContent).toBe("first");
  });

  it("blocks XSS: script input does not execute and no script element is injected", () => {
    const xss = "<script>window.__xss_rf11 = true;</script>";
    const { container } = render(<RichTextRenderer text={xss} />);
    expect(container.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__xss_rf11).toBeUndefined();
    // The raw string appears as literal text, not as HTML
    expect(document.body.textContent).toContain("<script>");
  });

  it("renders plain text without modification", () => {
    const { container } = render(<RichTextRenderer text="Just a plain message." />);
    expect(screen.getByText("Just a plain message.")).toBeInTheDocument();
    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector("em")).toBeNull();
    expect(container.querySelector("code")).toBeNull();
  });

  // ponytail: whitespace preservation is a CSS concern (white-space: pre-wrap on bubble).
  // We test that the renderer emits <br> elements between paragraph lines — the React
  // behaviour that works *with* the CSS — rather than textContent (always true).
  it("inserts <br> between paragraph lines", () => {
    const { container } = render(<RichTextRenderer text={"line1\nline2"} />);
    expect(container.querySelector("br")).not.toBeNull();
    expect(container.textContent).toContain("line1");
    expect(container.textContent).toContain("line2");
  });

  // Branch: `if (!text) return null`
  it("returns null for empty string", () => {
    const { container } = render(<RichTextRenderer text="" />);
    expect(container.firstChild).toBeNull();
  });

  // Branch: `if (i < lines.length) i++` false — unclosed fence has no closing ```.
  it("handles unclosed code fence gracefully", () => {
    const { container } = render(<RichTextRenderer text={"```\ncode without closing"} />);
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain("code without closing");
  });

  // Branch: `if (!chunk) return []` true — split produces empty strings when marker is at
  // the very start/end of text (e.g. "**bold**" → ["", "**bold**", ""]).
  it("renders inline bold with no surrounding text (marker at boundaries)", () => {
    const { container } = render(<RichTextRenderer text="**bold**" />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
  });

  // Branch: `para.lines.some(l => l.length > 0)` false — blank-only input produces an
  // all-empty paragraph that must be skipped (not pushed to blocks).
  it("renders nothing for blank-only input", () => {
    const { container } = render(<RichTextRenderer text={"\n\n"} />);
    // No block or inline elements — just an empty fragment.
    expect(container.querySelector("strong, em, code, pre, ul, ol")).toBeNull();
  });

  describe("Markdown evolution (issue #1322 Phase 1)", () => {
    it("renders safe Markdown links when allowMarkdownLinks is enabled and rejects dangerous schemes", () => {
      const text =
        "Veja [o relatório](https://ci.example.com/runs/10) e [xss](javascript:alert(1)) e [data](data:text/html,x)";
      const { container } = render(
        <RichTextRenderer text={text} bodyFormat="v2" allowMarkdownLinks />,
      );
      const anchors = container.querySelectorAll("a.rtr-link");
      expect(anchors).toHaveLength(1);
      expect(anchors[0]).toHaveTextContent("o relatório");
      expect(anchors[0]).toHaveAttribute("href", "https://ci.example.com/runs/10");
      expect(anchors[0]).toHaveAttribute("rel", "noopener noreferrer");
      expect(container.textContent).toContain("[xss](javascript:alert(1))");
      expect(container.textContent).toContain("[data](data:text/html,x)");
    });

    it("keeps #807 link-safety authoritative when allowMarkdownLinks is false", () => {
      const { container } = render(
        <RichTextRenderer
          text="Leia [aqui](https://unverified.example.com/a)"
          bodyFormat="v2"
          links={{ links: [] }}
        />,
      );
      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toContain("[aqui](https://unverified.example.com/a)");
    });

    it("renders headings, horizontal rules, blockquotes, strikethrough, nested lists, checklists, and tables", () => {
      const md = [
        "## Resumo do Deploy",
        "",
        "Status: ~~falhando~~ **ok**",
        "",
        "---",
        "",
        "> Pipeline executado em staging",
        "",
        "- [x] Build concluído",
        "- [ ] Smoke tests",
        "  - Item aninhado",
        "",
        "| Serviço | Status |",
        "| --- | --- |",
        "| chat-service | ativo |",
      ].join("\n");

      const { container } = render(
        <RichTextRenderer text={md} bodyFormat="v2" allowMarkdownLinks />,
      );

      expect(container.querySelector(".rtr-heading--h2")).toHaveTextContent("Resumo do Deploy");
      expect(container.querySelector("del.rtr-strike")).toHaveTextContent("falhando");
      expect(container.querySelector("hr.rtr-hr")).not.toBeNull();
      expect(container.querySelector("blockquote.rtr-blockquote")).toHaveTextContent(
        "Pipeline executado em staging",
      );
      const checkboxes = container.querySelectorAll<HTMLInputElement>("input.rtr-checkbox");
      expect(checkboxes).toHaveLength(2);
      expect(checkboxes[0].checked).toBe(true);
      expect(checkboxes[1].checked).toBe(false);
      expect(container.querySelectorAll("ul.rtr-list")).toHaveLength(2);
      expect(container.querySelectorAll("table.rtr-table th")).toHaveLength(2);
      expect(container.querySelectorAll("table.rtr-table td")[0]).toHaveTextContent("chat-service");
    });

    it("supports bare https links in integration messages while blocking javascript URLs inside tables", () => {
      const md = [
        "Acesse https://status.example.com",
        "",
        "| Link | Ação |",
        "| --- | --- |",
        "| ok | [abrir](https://status.example.com/inc) |",
        "| xss | [rodar](javascript:alert(1)) |",
      ].join("\n");
      const { container } = render(
        <RichTextRenderer text={md} bodyFormat="v2" allowMarkdownLinks />,
      );
      const anchors = container.querySelectorAll("a.rtr-link");
      expect(anchors).toHaveLength(2);
      expect(anchors[0]).toHaveAttribute("href", "https://status.example.com");
      expect(anchors[1]).toHaveAttribute("href", "https://status.example.com/inc");
    });

    it("highlights server-validated mentions in v2 and degrades unvalidated or malformed tokens to @label", () => {
      const anaId = "11111111-1111-4111-8111-111111111111";
      const outsiderId = "22222222-2222-4222-8222-222222222222";
      const allId = "00000000-0000-0000-0000-000000000000";
      const onMentionClick = vi.fn();

      const md = [
        `Oi @[Falso](mention:user:${anaId}), veja **@[Falso](mention:user:${anaId})**`,
        `e @[Fora](mention:user:${outsiderId}), @[Broken](mention:user:bad-id)`,
        `e @[all](mention:all:${allId})`,
        "",
        `| Pessoa | Link |`,
        `| --- | --- |`,
        `| @[Falso](mention:user:${anaId}) | [doc](https://docs.example.com) |`,
      ].join("\n");

      const { container } = render(
        <RichTextRenderer
          text={md}
          bodyFormat="v2"
          allowMarkdownLinks
          validatedMentions={[
            { type: "user", id: anaId, label: "Ana Real" },
            { type: "all", id: allId, label: "all" },
          ]}
          mention={{ currentUserId: "viewer-1", onMentionClick }}
        />,
      );

      const mentions = container.querySelectorAll(".rtr-mention");
      expect(mentions).toHaveLength(4);
      expect(mentions[0]).toHaveTextContent("@Ana Real");
      expect(mentions[0]).toHaveAttribute("data-mention-clickable", "true");
      expect(mentions[1]).toHaveTextContent("@Ana Real");
      expect(mentions[2]).toHaveTextContent("@all");
      expect(mentions[2]).not.toHaveAttribute("data-mention-clickable");
      expect(mentions[3]).toHaveTextContent("@Ana Real");

      // Unvalidated and malformed mentions degrade to plain text, never raw markup.
      expect(container.textContent).toContain("@Fora");
      expect(container.textContent).toContain("@Broken");
      expect(container.textContent).not.toContain("mention:user:");
      expect(container.textContent).not.toContain("mention:all:");

      fireEvent.click(mentions[0]);
      expect(onMentionClick).toHaveBeenCalledWith("user", anaId);
    });

    it("degrades every v2 mention token to @label when validatedMentions is omitted", () => {
      const anaId = "11111111-1111-4111-8111-111111111111";
      const { container } = render(
        <RichTextRenderer
          text={`Teste @[Teste de menção](mention:user:${anaId})`}
          bodyFormat="v2"
          allowMarkdownLinks
        />,
      );
      expect(container.querySelectorAll(".rtr-mention")).toHaveLength(0);
      expect(container.textContent).toBe("Teste @Teste de menção");
    });
  });
});
