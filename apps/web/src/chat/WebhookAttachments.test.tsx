import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import WebhookAttachments from "./WebhookAttachments";
import { parseWebhookAttachments } from "./webhookAttachments";
import type { WebhookAttachment } from "./chatTypes";

describe("parseWebhookAttachments", () => {
  it("normalizes valid cards and filters unsafe actions or malformed items", () => {
    const parsed = parseWebhookAttachments([
      {
        type: "card",
        title: "Deploy prod",
        severity: "SUCCESS",
        description: "Veja [o log](https://ci.example.com/1)",
        fields: [
          { label: "Versão", value: "`v1.4.0`" },
          { label: "Inválido", value: "" },
        ],
        actions: [
          { type: "link", label: "Abrir", url: "https://ci.example.com/1" },
          { type: "link", label: "XSS", url: "javascript:alert(1)" },
          { type: "button", label: "Callback", url: "https://ci.example.com/cb" },
        ],
        footer: "Pipeline #12",
      },
      { type: "unknown", title: "Ignored" },
      { type: "card" },
    ]);

    expect(parsed).toEqual([
      {
        type: "card",
        title: "Deploy prod",
        severity: "success",
        description: "Veja [o log](https://ci.example.com/1)",
        fields: [{ label: "Versão", value: "`v1.4.0`" }],
        actions: [{ type: "link", label: "Abrir", url: "https://ci.example.com/1" }],
        footer: "Pipeline #12",
      },
    ]);
  });

  it("returns undefined for empty or non-array inputs", () => {
    expect(parseWebhookAttachments(undefined)).toBeUndefined();
    expect(parseWebhookAttachments([])).toBeUndefined();
    expect(parseWebhookAttachments("invalid")).toBeUndefined();
  });
});

describe("WebhookAttachments component", () => {
  const sampleCards: WebhookAttachment[] = [
    {
      type: "card",
      title: "Latência acima do SLO",
      severity: "warning",
      description: "p95 > **450ms** em *chat-service* — [Grafana](https://metrics.example.com/d/1)",
      fields: [
        { label: "Região", value: "sa-east-1" },
        { label: "Instâncias", value: "`3/3`" },
      ],
      actions: [
        { type: "link", label: "Ver dashboard", url: "https://metrics.example.com/d/1" },
        { type: "link", label: "Unsafe", url: "javascript:alert(1)" },
      ],
      footer: "Prometheus Alertmanager",
    },
    { type: "card", title: "Rollback pronto", severity: "error" },
    { type: "card", title: "Canary OK", severity: "success" },
    { type: "card", title: "Nota informativa", severity: "info" },
  ];

  it("renders severity badges with accessible text labels, markdown, fields, safe actions and footer", () => {
    const { container } = render(<WebhookAttachments attachments={sampleCards} />);
    const cards = screen.getAllByTestId("webhook-card");
    expect(cards).toHaveLength(4);
    expect(cards[0]).toHaveAttribute("data-severity", "warning");

    const severities = screen.getAllByTestId("webhook-card-severity").map((el) => el.textContent);
    expect(severities[0]).toContain("Aviso");
    expect(severities[1]).toContain("Erro");
    expect(severities[2]).toContain("Sucesso");
    expect(severities[3]).toContain("Informação");

    expect(container.querySelector(".webhook-card__description strong")).toHaveTextContent("450ms");
    expect(container.querySelector(".webhook-card__description em")).toHaveTextContent(
      "chat-service",
    );
    expect(screen.getByText("Região")).toBeInTheDocument();
    expect(screen.getByText("sa-east-1")).toBeInTheDocument();
    expect(screen.getByText("Prometheus Alertmanager")).toBeInTheDocument();

    const actionLink = screen.getByRole("link", { name: /Ver dashboard/ });
    expect(actionLink).toHaveAttribute("href", "https://metrics.example.com/d/1");
    expect(actionLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("link", { name: /Unsafe/ })).toBeNull();
  });

  it("renders nothing when attachments is empty or omitted", () => {
    const { container } = render(<WebhookAttachments attachments={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
