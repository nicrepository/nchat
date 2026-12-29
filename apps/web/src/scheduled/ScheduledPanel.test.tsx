/** Issue #1395: what each scheduled message carries, and taking it off. */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChannelAttachment, MessageReference } from "../chat/chatTypes";
import type { ScheduledMessage } from "./scheduledApi";
import { ScheduledPanel } from "./ScheduledPanel";

vi.mock("../chat/useAttachmentPreview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat/useAttachmentPreview")>()),
  useAttachmentPreview: () => ({ previewUrl: null, onLoadError: vi.fn() }),
}));

const update = vi.fn();
const cancel = vi.fn();
const sendNow = vi.fn();
beforeEach(() => {
  for (const action of [update, cancel, sendNow]) action.mockReset().mockResolvedValue(true);
});

// The rich editor has its own tests; here it is a button that saves.
vi.mock("./ScheduledEditor", () => ({
  ScheduledEditor: ({ onSave }: { onSave: (body: string, format: string) => void }) => (
    <button onClick={() => onSave("Novo texto", "v3")}>Salvar</button>
  ),
}));

const file = (id: string, filename: string): ChannelAttachment => ({
  id,
  filename,
  contentType: "image/png",
  size: 2048,
  status: "clean",
  previewStatus: "ready",
  createdAt: "",
});
const quoted: MessageReference = {
  available: true,
  messageId: "p",
  targetType: "channel",
  targetId: "c1",
  targetLabel: "Projetos",
  authorDisplayName: "Rafael",
  bodyText: "Quem fecha o relatório?",
  bodyFormat: "v3",
  createdAt: "2026-12-29T09:00:00Z",
  linkSafetyState: "",
};
const base: ScheduledMessage = {
  id: "s1",
  bodyText: "Segue o arquivo",
  bodyFormat: "v3",
  priority: "standard",
  sendAt: new Date(Date.now() + 26 * 3600_000),
  status: "scheduled",
};

function show(change: Partial<ScheduledMessage>) {
  render(
    <ScheduledPanel
      conversationName="Projetos"
      onClose={vi.fn()}
      scheduled={{
        items: [{ ...base, ...change }],
        error: null,
        clearError: vi.fn(),
        schedule: vi.fn(),
        update,
        cancel,
        sendNow,
      }}
    />,
  );
  return within(screen.getByTestId("scheduled-item-s1"));
}

describe("what a scheduled message carries", () => {
  it("shows the reply, the quote, the files and what it asks for", () => {
    const row = show({
      priority: "urgent",
      acknowledgementRequired: true,
      persistentNotifications: true,
      parent: quoted,
      reference: { ...quoted, authorDisplayName: "" },
      attachmentIds: ["f"],
      attachments: [file("f", "quadro.png")],
    });
    expect(row.getByTestId("scheduled-reply")).toHaveTextContent("Resposta a Rafael");
    expect(row.getByTestId("scheduled-reply")).toHaveTextContent("Quem fecha o relatório?");
    expect(row.getByTestId("scheduled-quote")).toHaveTextContent("Citação de alguém");
    expect(row.getByTestId("scheduled-file")).toHaveTextContent("quadro.png");
    expect(row.getByText("Pede confirmação")).toBeInTheDocument();
    expect(row.getByText("Com lembretes")).toBeInTheDocument();
  });

  it("takes one file off, and keeps the time", async () => {
    const row = show({
      attachmentIds: ["f", "g"],
      attachments: [file("f", "a.png"), file("g", "b.png")],
    });
    fireEvent.click(row.getByRole("button", { name: "Tirar a.png" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ removeAttachmentIds: ["f"], sendAt: base.sendAt }),
      ),
    );
  });

  it("does not take off the last thing the message has", () => {
    const row = show({ bodyText: "", attachmentIds: ["f"], attachments: [file("f", "a.png")] });
    expect(row.queryByRole("button", { name: "Tirar a.png" })).toBeNull();
    expect(row.getByTestId("scheduled-delete")).toBeInTheDocument();
  });

  it("offers nothing to take off while it is being sent", () => {
    const row = show({ status: "sending", parent: quoted });
    expect(row.queryByRole("button", { name: "Tirar resposta" })).toBeNull();
  });
});

describe("what its author does with it", () => {
  it("saves a new text at the same time", async () => {
    const row = show({});
    fireEvent.click(row.getByTestId("scheduled-edit"));
    fireEvent.click(row.getByRole("button", { name: "Salvar" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("s1", {
        bodyText: "Novo texto",
        bodyFormat: "v3",
        priority: "standard",
        sendAt: base.sendAt,
      }),
    );
  });

  it("sends it now", async () => {
    const row = show({});
    fireEvent.click(row.getByRole("button", { name: "Enviar agora" }));
    await waitFor(() => expect(sendNow).toHaveBeenCalledWith("s1"));
  });

  it("deletes it only after a confirmation", async () => {
    const row = show({});
    fireEvent.click(row.getByTestId("scheduled-delete"));
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(row.getByRole("button", { name: /^Excluir/ }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith("s1"));
  });
});

describe("a message that failed", () => {
  const failed = { status: "failed" as const, sendAt: new Date(Date.now() - 3600_000) };
  const tomorrow = () => fireEvent.click(screen.getByTestId("schedule-preset-tomorrow"));

  it("takes the lost reply off and goes out at a new time, in one step", async () => {
    const row = show({ ...failed, failureReason: "reference", parent: { available: false } });
    expect(row.getByText(/Tire-a e reagende/)).toBeInTheDocument();
    expect(row.getByText("A mensagem respondida não está mais disponível")).toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Tirar resposta" }));
    expect(update).not.toHaveBeenCalled();
    expect(row.queryByTestId("scheduled-reply")).toBeNull();
    tomorrow();
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    const [, change] = update.mock.lastCall!;
    expect(change.removeReference).toBe(true);
    expect(change.sendAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps the new text until the new time is chosen", async () => {
    const row = show({ ...failed, failureReason: "blocked_link" });
    fireEvent.click(row.getByTestId("scheduled-edit"));
    fireEvent.click(row.getByRole("button", { name: "Salvar" }));
    expect(await row.findByText("Novo texto")).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
    tomorrow();
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ bodyText: "Novo texto" }),
      ),
    );
  });

  it("counts the files that are gone and takes them off together", async () => {
    const row = show({
      ...failed,
      failureReason: "attachment",
      attachmentIds: ["f", "g", "h"],
      attachments: [file("f", "a.png")],
    });
    expect(row.getByText("2 arquivos não estão mais disponíveis")).toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Tirar o que não existe mais" }));
    tomorrow();
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ removeAttachmentIds: ["g", "h"] }),
      ),
    );
  });

  it("gives up what was taken off when the new time is not chosen", () => {
    const row = show({ ...failed, failureReason: "reference", reference: { available: false } });
    fireEvent.click(row.getByRole("button", { name: "Tirar citação" }));
    fireEvent.click(row.getByRole("button", { name: "Cancelar" }));
    expect(row.getByText("A mensagem citada não está mais disponível")).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });
});
