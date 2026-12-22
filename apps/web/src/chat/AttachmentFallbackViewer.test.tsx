import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AttachmentFallbackViewer from "./AttachmentFallbackViewer";
import type { ChannelAttachment } from "./chatTypes";

const mockContent = vi.hoisted(() => vi.fn());
vi.mock("./filesApi", () => ({
  fetchAttachmentContent: (...args: unknown[]) => mockContent(...args),
}));

function makeAttachment(overrides: Partial<ChannelAttachment> = {}): ChannelAttachment {
  return {
    id: "fb-1",
    filename: "backup.json",
    contentType: "application/json",
    size: 4096,
    status: "clean",
    previewStatus: "blocked",
    createdAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  mockContent.mockReset().mockResolvedValue(new Blob(['{"ok":true}']));
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => "blob:fb-1"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AttachmentFallbackViewer", () => {
  it("renders safe metadata in the unified shell without fetching content on mount", () => {
    render(
      <AttachmentFallbackViewer
        attachment={makeAttachment()}
        context={{
          sender: { id: "u-1", displayName: "Ana" },
          conversationLabel: "#ops",
        }}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "backup.json" });
    expect(
      within(dialog).getByText("Não é possível visualizar este formato no NChat."),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("JSON · 4,0 KB")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Baixar arquivo" })).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/https?:\/\//i);
    expect(mockContent).not.toHaveBeenCalled();
  });

  it("downloads a clean file and reports download failure cleanly", async () => {
    const user = userEvent.setup();
    render(<AttachmentFallbackViewer attachment={makeAttachment()} onClose={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Baixar arquivo" }));
    await waitFor(() => expect(mockContent).toHaveBeenCalledWith("fb-1"));

    mockContent.mockRejectedValueOnce(new Error("503"));
    await user.click(screen.getByRole("button", { name: "Baixar arquivo" }));
    expect(await screen.findByText("Não foi possível baixar o arquivo.")).toBeInTheDocument();
  });

  it("hides download controls for non-clean attachments", () => {
    const { rerender } = render(
      <AttachmentFallbackViewer
        attachment={makeAttachment({ status: "pending_scan" })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Baixar arquivo" })).not.toBeInTheDocument();

    rerender(
      <AttachmentFallbackViewer
        attachment={makeAttachment({ status: "rejected" })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Baixar arquivo" })).not.toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AttachmentFallbackViewer attachment={makeAttachment()} onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
