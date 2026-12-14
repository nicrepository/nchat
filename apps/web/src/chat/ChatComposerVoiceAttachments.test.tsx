import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Code review regression (issue #670): the voice recorder must never combine
 * with pending attachments. Recording a voice message sends through
 * `onSend("", [attachmentId])` directly — it does not go through
 * handleComposerSend and does not know about `pendingAttachments` — so
 * starting a recording while an attachment is queued, uploading or already
 * uploaded would either silently drop that attachment from the next send or
 * require merging two independent media types with no UX for it. Neither is
 * acceptable, so recording must not even start while one exists.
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
import type { WorkspaceAttachmentLimits } from "./chatApi";
import type { MessagePriorityIntent } from "./messagePriority";
import type { SendResult } from "./useMessages";

const MIB = 1024 * 1024;

function fileOfSize(bytes: number, name = "relatorio.pdf"): File {
  const file = new File(["x"], name, { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: bytes });
  return file;
}

function uploadedAttachment() {
  return {
    id: "a-1",
    filename: "relatorio.pdf",
    contentType: "application/pdf",
    size: 1024,
    status: "pending_scan" as const,
    previewStatus: "unsupported" as const,
    createdAt: "2026-08-03T12:00:00Z",
  };
}

const limits: WorkspaceAttachmentLimits = {
  maxUploadBytes: 8 * MIB,
  maxFiles: 10,
  maxBytes: 512 * MIB,
};

function renderComposer() {
  // Typed with every argument a send carries (issue #822), because the voice
  // block below asserts the priority this composer states.
  const onSend =
    vi.fn<
      (
        body: string,
        attachmentIds?: string[],
        priority?: MessagePriorityIntent,
      ) => Promise<SendResult>
    >();
  onSend.mockResolvedValue({ status: "sent" });
  const view = render(
    <ChatComposer
      bodyFormat="v2"
      placeholder="Mensagem..."
      onSend={onSend}
      uploadTarget={{ kind: "channel", id: "ch-1" }}
      attachmentLimits={limits}
    />,
  );
  return { ...view, onSend };
}

const fileInput = () => screen.getByTestId("chat-composer-file-input") as HTMLInputElement;
const composerBox = () => screen.getByTestId("chat-composer-box");
const recordButton = () => screen.getByTestId("chat-composer-record-btn") as HTMLButtonElement;

/** A DataTransfer carrying the given files, as a real drag/drop would. */
function dropData(files: File[]): DataTransfer {
  return {
    files,
    items: files as unknown as DataTransferItemList,
    types: files.length > 0 ? ["Files"] : ["text/plain"],
    getData: vi.fn(() => ""),
    setData: vi.fn(),
    clearData: vi.fn(),
    dropEffect: "none",
    setDragImage: vi.fn(),
  } as unknown as DataTransfer;
}

// A minimal MediaRecorder fake, just enough to drive the state machine into
// an actual `recording` phase — the disabled-button tests above never reach
// this far, but the drag-and-drop regression below needs a real recording in
// progress, not just the mic button's own disabled state.
class FakeMediaRecorder {
  static isTypeSupported(type: string): boolean {
    return type === "audio/webm;codecs=opus";
  }
  state: "inactive" | "recording" | "paused" = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  start(): void {
    this.state = "recording";
  }
  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["chunk"]) });
    this.onstop?.();
  }
}

function fakeMicStream(): MediaStream {
  const tracks = [{ stop: vi.fn() }];
  return { getTracks: () => tracks } as unknown as MediaStream;
}

// The mic button is only rendered when the recorder reports itself
// `supported`, which requires both getUserMedia and an accepted
// MediaRecorder format — neither exists in jsdom by default.
let getUserMedia: ReturnType<typeof vi.fn>;
const originalMediaDevices = navigator.mediaDevices;

beforeEach(() => {
  mockFetchMentionCandidates.mockReset().mockResolvedValue([]);
  mockUploadAttachment.mockReset().mockResolvedValue(uploadedAttachment());
  mockDeleteAttachment.mockReset().mockResolvedValue(undefined);
  getUserMedia = vi.fn(async () => fakeMicStream());
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
});

afterEach(() => {
  Object.defineProperty(navigator, "mediaDevices", {
    value: originalMediaDevices,
    configurable: true,
  });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("voice recording vs pending attachments", () => {
  it("enables the record button when the composer holds no attachment", () => {
    renderComposer();

    expect(recordButton()).toBeEnabled();
  });

  it("disables the record button once an attachment reaches success, and never starts a recording", async () => {
    renderComposer();

    await userEvent.upload(fileInput(), fileOfSize(1024));
    // "pronto para enviar" — the same success state handleComposerSend reads
    // pendingAttachments from.
    await screen.findByTestId("chat-composer-pending-attachment");

    expect(recordButton()).toBeDisabled();

    // Defensive: even a click reaching a disabled button must not start a
    // recording. fireEvent, unlike userEvent, does not itself refuse to
    // dispatch on a disabled element, so this also exercises the click
    // handler's own guard.
    fireEvent.click(recordButton());
    expect(getUserMedia).not.toHaveBeenCalled();

    // The attachment itself is untouched: still listed, still sendable.
    expect(screen.getByTestId("chat-composer-pending-attachment")).toBeInTheDocument();
  });

  it("disables the record button while an attachment is still uploading, before it reaches success", async () => {
    let resolveUpload: (value: unknown) => void = () => undefined;
    mockUploadAttachment.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    renderComposer();

    await userEvent.upload(fileInput(), fileOfSize(1024));
    await waitFor(() => expect(mockUploadAttachment).toHaveBeenCalledOnce());

    expect(recordButton()).toBeDisabled();

    resolveUpload(uploadedAttachment());
    await screen.findByTestId("chat-composer-pending-attachment");
    expect(recordButton()).toBeDisabled();
  });

  it("re-enables the record button once the attachment is removed", async () => {
    renderComposer();

    await userEvent.upload(fileInput(), fileOfSize(1024));
    await screen.findByTestId("chat-composer-pending-attachment");
    expect(recordButton()).toBeDisabled();

    await userEvent.click(screen.getByTestId("chat-composer-remove-attachment"));

    await waitFor(() => expect(recordButton()).toBeEnabled());
  });

  it("gives an accessible reason for the disabled state without relying on color", async () => {
    renderComposer();

    await userEvent.upload(fileInput(), fileOfSize(1024));
    await screen.findByTestId("chat-composer-pending-attachment");

    expect(recordButton()).toHaveAttribute("disabled");
    expect(recordButton()).toHaveAttribute("aria-description", expect.stringMatching(/anexo/i));
    expect(recordButton()).not.toHaveAttribute("title");
    // The action name itself stays stable — a screen reader still announces
    // what the control is for, not just that it is unavailable.
    expect(recordButton()).toHaveAccessibleName("Gravar mensagem de voz");
  });
});

// The inverse of the block above: the picker and the attach button already
// disappear while recording (the whole toolbar row is hidden), but the
// composer box's own drag-and-drop handlers stay bound regardless — they are
// what this regression is about. A voice recording must stay just as
// isolated from a dropped file as it is from an already-selected one.
describe("voice recording vs drag-and-drop attachments", () => {
  async function startRecording() {
    renderComposer();
    await userEvent.click(recordButton());
    // "recording", not merely "requesting_permission": the pause/stop
    // controls only render once MediaRecorder has actually started.
    await screen.findByTestId("chat-voice-pauseresume");
  }

  it("dragover during recording still suppresses native browser handling but shows no drop target", async () => {
    await startRecording();

    // fireEvent returns false when a cancelable event's preventDefault() was
    // called — this is what stops the browser from taking over the drag
    // (e.g. opening the file) even though the drop itself will be a no-op.
    const notCancelled = fireEvent.dragOver(composerBox(), {
      dataTransfer: dropData([fileOfSize(1024)]),
    });

    expect(notCancelled).toBe(false);
    expect(composerBox()).not.toHaveClass("chat-msg-area__composer-box--drag");
  });

  it("drop during recording is fully ignored: no upload, no attachment, recording keeps running", async () => {
    await startRecording();

    fireEvent.dragOver(composerBox(), { dataTransfer: dropData([fileOfSize(1024)]) });
    expect(composerBox()).not.toHaveClass("chat-msg-area__composer-box--drag");

    const notCancelled = fireEvent.drop(composerBox(), {
      dataTransfer: dropData([fileOfSize(1024)]),
    });
    expect(notCancelled).toBe(false);

    // Nothing was accepted: no upload started, no attachment item rendered,
    // no leftover "drop accepted" visual state.
    expect(mockUploadAttachment).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chat-composer-upload-status")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-composer-pending-attachment")).not.toBeInTheDocument();
    expect(composerBox()).not.toHaveClass("chat-msg-area__composer-box--drag");

    // The recording itself was completely undisturbed by the drop.
    expect(screen.getByTestId("chat-voice-recorder")).toBeInTheDocument();
    expect(screen.getByTestId("chat-voice-pauseresume")).toBeInTheDocument();
  });
});

/**
 * Code review regression (issue #822): the applied priority must travel with a
 * voice message, and must be retired on the same terms as a typed one.
 *
 * The defect: the voice path called `onSend("", [attachmentId])` with no third
 * argument, so a recording made while URGENTE was displayed above the composer
 * went out as standard — and, because nothing retired it either, the badge
 * stayed on screen and escalated whatever was composed next. The payload and
 * the screen disagreed in both directions at once.
 */
describe("voice message priority", () => {
  /** States a priority through the popover, exactly as a reader would. */
  function applyUrgentWithOptions() {
    fireEvent.click(screen.getByTestId("toolbar-priority-btn"));
    fireEvent.click(screen.getByTestId("priority-option-urgent"));
    fireEvent.click(screen.getByTestId("priority-acknowledgement"));
    fireEvent.click(screen.getByTestId("priority-persistent"));
    fireEvent.click(screen.getByTestId("priority-apply"));
  }

  /** Records, stops and sends — the whole voice lifecycle, untouched. */
  async function recordAndSend() {
    await userEvent.click(recordButton());
    await screen.findByTestId("chat-voice-pauseresume");
    await userEvent.click(screen.getByTestId("chat-voice-stop"));
    await userEvent.click(await screen.findByTestId("chat-voice-send"));
  }

  const urgentWithBoth = {
    priority: "urgent",
    acknowledgementRequired: true,
    persistentNotifications: true,
  };

  it("carries the applied priority on the voice message", async () => {
    const { onSend } = renderComposer();
    applyUrgentWithOptions();

    await recordAndSend();

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    const [body, attachmentIds, priority] = onSend.mock.calls[0];
    expect(body).toBe("");
    expect(attachmentIds).toEqual(["a-1"]);
    expect(priority).toEqual(urgentWithBoth);
  });

  it("retires the priority once the voice message is confirmed sent", async () => {
    renderComposer();
    applyUrgentWithOptions();
    expect(screen.getByTestId("composer-priority-summary")).toHaveTextContent("Urgente");

    await recordAndSend();

    await waitFor(() =>
      expect(screen.queryByTestId("composer-priority-summary")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("toolbar-priority-btn")).toHaveAccessibleName(
      "Prioridade da mensagem: Padrão",
    );
  });

  // A send that did not happen must not consume the configuration: the reader
  // still has an urgent message to send, and restating the priority after every
  // dropped connection is how they end up sending it as standard by accident.
  //
  // The recorder's own lifecycle is untouched by this issue and is what makes
  // the retry possible: a send that does not report `sent` keeps the recording
  // in review with its error, so pressing Enviar again is the retry — and it
  // must state exactly what the first attempt stated.
  it("keeps the priority applied for the retry when a send does not report sent", async () => {
    const { onSend } = renderComposer();
    onSend.mockResolvedValue({ status: "stale" });
    applyUrgentWithOptions();

    await recordAndSend();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][2]).toEqual(urgentWithBoth);

    // The retry, on a send that now succeeds.
    onSend.mockResolvedValue({ status: "sent" });
    await userEvent.click(await screen.findByTestId("chat-voice-send"));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1][2]).toEqual(urgentWithBoth);

    // And only now is it retired.
    await waitFor(() =>
      expect(screen.queryByTestId("composer-priority-summary")).not.toBeInTheDocument(),
    );
  });
});
