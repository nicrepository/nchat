import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RF-32: sending an already-uploaded attachment.
 *
 * The defect these tests exist for is the whole feature's original bug: the
 * upload succeeded, the attachment was persisted, and the composer then threw
 * the reference away — so Enviar stayed disabled and no message ever carried
 * the file. Every assertion below is about the reference surviving from the
 * upload to the send, and about the bytes never travelling twice.
 */

const { mockFetchMentionCandidates, mockUploadAttachment, mockDeleteAttachment } = vi.hoisted(
  () => ({
    mockFetchMentionCandidates: vi.fn(),
    mockUploadAttachment: vi.fn(),
    mockDeleteAttachment: vi.fn(),
  }),
);

vi.mock("./chatApi", () => ({
  fetchMentionCandidates: (...args: unknown[]) => mockFetchMentionCandidates(...args),
}));

vi.mock("./filesApi", async () => {
  const actual = await vi.importActual<typeof import("./filesApi")>("./filesApi");
  return {
    ...actual,
    uploadAttachment: (...args: unknown[]) => mockUploadAttachment(...args),
    deleteAttachmentDraft: (...args: unknown[]) => mockDeleteAttachment(...args),
  };
});

import ChatComposer from "./ChatComposer";
import { ApiRequestError } from "../lib/api";
import { standardPriorityIntent } from "./messagePriority";
import { useConversationDrafts, type ConversationDraftsApi } from "./useConversationDrafts";
import type { ChannelAttachment } from "./chatTypes";
import type { SendResult } from "./useMessages";

const attachment: ChannelAttachment = {
  id: "att-1",
  filename: "relatorio.pdf",
  contentType: "application/pdf",
  size: 1024,
  status: "pending_scan",
  previewStatus: "pending",
  createdAt: "",
};

function pdf(name = "relatorio.pdf"): File {
  return new File(["x"], name, { type: "application/pdf" });
}

type SendFn = (body: string, attachmentIds?: string[]) => Promise<SendResult>;

function renderComposer(
  onSend: ReturnType<typeof vi.fn<SendFn>>,
  target: { kind: "channel" | "dm"; id: string } | null = { kind: "channel", id: "ch-1" },
) {
  return render(
    <ChatComposer
      bodyFormat="v2"
      placeholder="Mensagem..."
      onSend={onSend}
      uploadTarget={target}
      attachmentLimits={{
        maxUploadBytes: 8 * 1024 * 1024,
        maxFiles: 10,
        maxBytes: 512 * 1024 * 1024,
      }}
    />,
  );
}

function makeOnSend(result: SendResult = { status: "sent" }) {
  const onSend = vi.fn<SendFn>();
  onSend.mockResolvedValue(result);
  return onSend;
}

async function uploadAFile(user: ReturnType<typeof userEvent.setup>) {
  await user.upload(screen.getByTestId("chat-composer-file-input"), pdf());
  await screen.findByTestId("chat-composer-pending-attachment");
}

const sendButton = () => screen.getByTestId("chat-send-btn");

/**
 * Types into the TipTap editor by pasting: a click into ProseMirror needs
 * layout jsdom does not have, and the text is all these tests care about.
 */
async function fillEditor(text: string) {
  const element = screen.getByTestId("chat-composer-input");
  fireEvent.paste(element, {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
      types: ["text/plain"],
      files: [],
    },
  });
  await waitFor(() => expect(element).toHaveTextContent(text));
}

beforeEach(() => {
  sessionStorage.clear();
  mockFetchMentionCandidates.mockReset().mockResolvedValue([]);
  mockUploadAttachment.mockReset().mockResolvedValue(attachment);
  mockDeleteAttachment.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("composer attachment send", () => {
  it("keeps the persisted attachment id after the upload", async () => {
    const user = userEvent.setup();
    renderComposer(makeOnSend());

    await uploadAFile(user);

    // The name is what the user sees; the id is what the send will carry, and
    // the next test is what proves it survived.
    expect(screen.getByTestId("chat-composer-pending-attachment")).toHaveTextContent(
      "relatorio.pdf",
    );
  });

  it("enables Enviar with an empty editor once an attachment is pending", async () => {
    const user = userEvent.setup();
    renderComposer(makeOnSend());

    expect(sendButton()).toBeDisabled();
    await uploadAFile(user);

    await waitFor(() => expect(sendButton()).toBeEnabled());
  });

  it("sends an attachment-only message with no body", async () => {
    const user = userEvent.setup();
    const onSend = makeOnSend();
    renderComposer(onSend);

    await uploadAFile(user);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("", ["att-1"], standardPriorityIntent);
    expect(mockDeleteAttachment).not.toHaveBeenCalled();
    // The bytes went up when the file was chosen. Pressing Enviar links a
    // reference; it must never upload anything again.
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("sends text and attachment together", async () => {
    const user = userEvent.setup();
    const onSend = makeOnSend();
    renderComposer(onSend);

    await uploadAFile(user);
    await fillEditor("veja isto");
    await user.click(sendButton());

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("veja isto", ["att-1"], standardPriorityIntent);
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("keeps Enviar unavailable while the upload is still running", async () => {
    const user = userEvent.setup();
    let finishUpload: (value: ChannelAttachment) => void = () => undefined;
    mockUploadAttachment.mockReturnValue(
      new Promise<ChannelAttachment>((resolve) => {
        finishUpload = resolve;
      }),
    );
    renderComposer(makeOnSend());

    await user.upload(screen.getByTestId("chat-composer-file-input"), pdf());
    await screen.findByTestId("chat-composer-upload-status");

    expect(sendButton()).toBeDisabled();

    finishUpload(attachment);
    await screen.findByTestId("chat-composer-pending-attachment");
    await waitFor(() => expect(sendButton()).toBeEnabled());
  });

  it("returns to the empty state when the pending attachment is removed", async () => {
    const user = userEvent.setup();
    const onSend = makeOnSend();
    renderComposer(onSend);

    await uploadAFile(user);
    await user.click(screen.getByTestId("chat-composer-remove-attachment"));

    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument(),
    );
    expect(sendButton()).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("clears the pending attachment after a confirmed send", async () => {
    const user = userEvent.setup();
    renderComposer(makeOnSend({ status: "sent" }));

    await uploadAFile(user);
    await user.click(sendButton());

    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument(),
    );
    expect(sendButton()).toBeDisabled();
  });

  it("preserves the pending attachment when the send goes stale", async () => {
    const user = userEvent.setup();
    renderComposer(makeOnSend({ status: "stale" }));

    await uploadAFile(user);
    await user.click(sendButton());

    // Still there, still sendable: the file is on the server and re-uploading
    // it to retry would be the one thing this feature must never do.
    expect(await screen.findByTestId("chat-composer-pending-attachment")).toBeInTheDocument();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("preserves the pending attachment when the send fails", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn<SendFn>().mockRejectedValue(new Error("network"));
    renderComposer(onSend);

    await uploadAFile(user);
    await user.click(sendButton());

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("chat-composer-pending-attachment")).toBeInTheDocument();
    await waitFor(() => expect(sendButton()).toBeEnabled());
  });

  it("does not carry an attachment from a previous destination", async () => {
    const user = userEvent.setup();
    const onSend = makeOnSend();
    const { rerender } = renderComposer(onSend);

    await uploadAFile(user);

    rerender(
      <ChatComposer
        bodyFormat="v2"
        placeholder="Mensagem..."
        onSend={onSend}
        uploadTarget={{ kind: "dm", id: "dm-9" }}
      />,
    );

    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument(),
    );
    expect(sendButton()).toBeDisabled();
    await fillEditor("nova conversa");
    await user.click(sendButton());

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("nova conversa", undefined, standardPriorityIntent);
  });

  it("reproduces #1100: blocks partial text-only send when Enter fires immediately after selecting a file before re-render", async () => {
    let drafts!: ConversationDraftsApi;
    let finishUpload!: (value: ChannelAttachment) => void;
    mockUploadAttachment.mockReturnValue(
      new Promise<ChannelAttachment>((resolve) => {
        finishUpload = resolve;
      }),
    );
    const onSend = makeOnSend({ status: "sent" });
    function DraftedRace() {
      const store = useConversationDrafts("u-race");
      drafts = store;
      return (
        <ChatComposer
          bodyFormat="v2"
          placeholder="Mensagem..."
          onSend={onSend}
          uploadTarget={{ kind: "channel", id: "ch-1" }}
          attachmentLimits={{
            maxUploadBytes: 8 * 1024 * 1024,
            maxFiles: 10,
            maxBytes: 512 * 1024 * 1024,
          }}
          drafts={store}
        />
      );
    }
    render(<DraftedRace />);

    await fillEditor("Texto antes do anexo");
    await waitFor(() => expect(sendButton()).toBeEnabled());
    const input = screen.getByTestId("chat-composer-input");
    const fileInput = screen.getByTestId("chat-composer-file-input");

    // Simulate choosing a file and clicking Enviar in the same tick before React commits the new queue state.
    act(() => {
      fireEvent.change(fileInput, { target: { files: [pdf()] } });
      fireEvent.click(sendButton());
    });

    // Must never send a text-only message without the selected attachment or wipe the editor text.
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveTextContent("Texto antes do anexo");
    expect(drafts.getDraft("channel:ch-1")?.text).toBeTruthy();

    await act(async () => {
      finishUpload(attachment);
    });
    await screen.findByTestId("chat-composer-pending-attachment");
    await waitFor(() => expect(sendButton()).toBeEnabled());

    await act(async () => {
      fireEvent.click(sendButton());
    });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("Texto antes do anexo", ["att-1"], standardPriorityIntent);
    await waitFor(() => expect(input.textContent?.trim()).toBe(""));
    expect(drafts.getDraft("channel:ch-1")).toBeUndefined();
  });

  it("blocks Enter during uploading->success boundary if still busy, and sends immediately once ready without stale closure", async () => {
    let drafts!: ConversationDraftsApi;
    let finishUpload!: (value: ChannelAttachment) => void;
    mockUploadAttachment.mockReturnValue(
      new Promise<ChannelAttachment>((resolve) => {
        finishUpload = resolve;
      }),
    );
    const onSend = makeOnSend({ status: "sent" });

    function DraftedWithObserver() {
      const store = useConversationDrafts("u-probe");
      drafts = store;
      return (
        <ChatComposer
          bodyFormat="v2"
          placeholder="Mensagem..."
          onSend={onSend}
          uploadTarget={{ kind: "channel", id: "ch-1" }}
          attachmentLimits={{
            maxUploadBytes: 8 * 1024 * 1024,
            maxFiles: 10,
            maxBytes: 512 * 1024 * 1024,
          }}
          drafts={store}
        />
      );
    }

    render(<DraftedWithObserver />);
    await fillEditor("Boundary ok");

    await act(async () => {
      fireEvent.change(screen.getByTestId("chat-composer-file-input"), {
        target: { files: [pdf()] },
      });
    });
    await screen.findByTestId("chat-composer-upload-status");
    const btn = sendButton() as HTMLButtonElement;
    expect(btn).toBeDisabled();

    // Fire Enter the moment Enviar flips enabled (before any post-paint timer).
    const input = screen.getByTestId("chat-composer-input");
    const observer = new MutationObserver(() => {
      if (btn.disabled) return;
      observer.disconnect();
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    observer.observe(btn, { attributes: true, attributeFilter: ["disabled"] });

    await act(async () => {
      finishUpload(attachment);
    });
    observer.disconnect();

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("Boundary ok", ["att-1"], standardPriorityIntent);
    await waitFor(() => expect(input.textContent?.trim()).toBe(""));
    expect(drafts.getDraft("channel:ch-1")).toBeUndefined();
  });

  it("sends updated text when edited during upload, preserves content on error/invalid confirmation, and deduplicates double submit", async () => {
    const user = userEvent.setup();
    let drafts!: ConversationDraftsApi;
    let finishUpload!: (value: ChannelAttachment) => void;
    mockUploadAttachment.mockReturnValue(
      new Promise<ChannelAttachment>((resolve) => {
        finishUpload = resolve;
      }),
    );

    let resolveSecondSend!: (result: SendResult) => void;
    const onSend = vi
      .fn<SendFn>()
      .mockRejectedValueOnce(new ApiRequestError(502, "invalid_send_response", "Falha"))
      .mockReturnValueOnce(new Promise<SendResult>((resolve) => (resolveSecondSend = resolve)));

    function DraftedRetry() {
      const store = useConversationDrafts("u-retry");
      drafts = store;
      return (
        <ChatComposer
          bodyFormat="v2"
          placeholder="Mensagem..."
          onSend={onSend}
          replyPreview={{
            authorLabel: "Ana",
            bodyText: "oi",
            bodyFormat: "v2",
            isRemoved: false,
          }}
          uploadTarget={{ kind: "channel", id: "ch-1" }}
          attachmentLimits={{
            maxUploadBytes: 8 * 1024 * 1024,
            maxFiles: 10,
            maxBytes: 512 * 1024 * 1024,
          }}
          drafts={store}
        />
      );
    }

    render(<DraftedRetry />);
    await fillEditor("Texto inicial");
    act(() => drafts.setReply("channel:ch-1", "reply-1"));

    await user.upload(screen.getByTestId("chat-composer-file-input"), pdf());
    await screen.findByTestId("chat-composer-upload-status");

    // User edits while upload is still in flight
    await fillEditor(" + editado durante upload");

    await act(async () => {
      finishUpload(attachment);
    });
    await screen.findByTestId("chat-composer-pending-attachment");
    await waitFor(() => expect(sendButton()).toBeEnabled());

    // First send fails with invalid confirmation: text, reply, and attachment must stay intact
    await user.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe("Texto inicial + editado durante upload");
    expect(onSend.mock.calls[0][1]).toEqual(["att-1"]);

    const input = screen.getByTestId("chat-composer-input");
    expect(input).toHaveTextContent("Texto inicial + editado durante upload");
    expect(screen.getByTestId("chat-composer-pending-attachment")).toBeInTheDocument();
    expect(drafts.getDraft("channel:ch-1")?.replyToMessageId).toBe("reply-1");
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);

    // Retry with double-click: must fire only once
    await user.dblClick(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveSecondSend({ status: "sent" });
    });

    await waitFor(() => expect(input.textContent?.trim()).toBe(""));
    expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument();
    expect(drafts.getDraft("channel:ch-1")).toBeUndefined();
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("supports upload failure retry, removal, and re-selecting the same file with preserved text", async () => {
    const user = userEvent.setup();
    mockUploadAttachment
      .mockRejectedValueOnce(new Error("upload down"))
      .mockResolvedValueOnce(attachment)
      .mockResolvedValueOnce({ ...attachment, id: "att-2" });
    const onSend = makeOnSend({ status: "sent" });
    renderComposer(onSend);

    await fillEditor("Texto mantido no retry");
    const sameFile = pdf("mesmo.pdf");
    await user.upload(screen.getByTestId("chat-composer-file-input"), sameFile);
    const retryBtn = await screen.findByRole("button", { name: "Tentar novamente" });
    expect(sendButton()).toBeDisabled();

    await user.click(retryBtn);
    await screen.findByTestId("chat-composer-pending-attachment");
    expect(screen.getByTestId("chat-composer-input")).toHaveTextContent("Texto mantido no retry");

    // Remove and re-select the exact same file
    await user.click(screen.getByTestId("chat-composer-remove-attachment"));
    await waitFor(() =>
      expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument(),
    );
    await user.upload(screen.getByTestId("chat-composer-file-input"), sameFile);
    await screen.findByTestId("chat-composer-pending-attachment");

    await user.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      "Texto mantido no retry",
      ["att-2"],
      standardPriorityIntent,
    );
  });
});
