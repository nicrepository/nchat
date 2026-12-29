/** What the redesign changes in the composer (issue #1385), and only in it. */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./filesApi", async () => ({
  ...(await vi.importActual<typeof import("./filesApi")>("./filesApi")),
  uploadAttachment: () => new Promise(() => undefined),
}));

import { setRedesign } from "../redesign/appearance";
import ChatComposer from "./ChatComposer";
import MessagePriorityDialog from "./MessagePriorityDialog";
import { standardPriorityIntent } from "./messagePriority";

function viewport(width: number) {
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? 0);
    return { matches: width <= max, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  });
}

function renderComposer(maxFiles = 2) {
  render(
    <ChatComposer
      bodyFormat="v2"
      placeholder="Mensagem..."
      onSend={vi.fn().mockResolvedValue({ status: "sent" })}
      uploadTarget={{ kind: "channel", id: "ch-1" }}
      attachmentLimits={{ maxUploadBytes: 1e6, maxFiles, maxBytes: 1e7 }}
    />,
  );
}

const attach = (...names: string[]) =>
  fireEvent.change(screen.getByTestId("chat-composer-file-input"), {
    target: { files: names.map((name) => new File([name], name, { type: "application/pdf" })) },
  });
const mic = () => screen.queryByTestId("chat-composer-record-btn");
const send = () => screen.queryByTestId("chat-send-btn");

beforeEach(() => {
  setRedesign(true);
  vi.stubGlobal(
    "MediaRecorder",
    class {
      static isTypeSupported = () => true;
    },
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
});

afterEach(() => {
  setRedesign(false);
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

describe("the last button on a phone", () => {
  it("is the microphone with nothing to send, and Enviar as soon as there is", async () => {
    viewport(360);
    renderComposer();
    await waitFor(() => expect(mic()).toBeEnabled());
    expect(send()).toBeNull();
    act(() => screen.getByTestId("chat-composer-input").focus());
    await userEvent.keyboard("oi");
    await waitFor(() => expect(send()).toBeEnabled());
    expect(mic()).toBeNull();
  });

  it("is Enviar, waiting, while a file goes up: no recording can start then", async () => {
    viewport(360);
    renderComposer();
    await waitFor(() => expect(mic()).toBeEnabled());
    act(() => attach("a.pdf"));
    await waitFor(() => expect(send()).toBeDisabled());
    expect(mic()).toBeNull();
  });

  it.each([
    ["wider than a phone", true, 834],
    ["with the current look", false, 360],
  ])("leaves both on screen %s", async (_, redesign, width) => {
    setRedesign(redesign);
    viewport(width);
    renderComposer();
    await waitFor(() => expect(mic()).toBeInTheDocument());
    expect(send()).toBeInTheDocument();
  });
});

describe("the files", () => {
  it("come before the text, and offer another only up to the server's limit", async () => {
    renderComposer(2);
    act(() => attach("a.pdf"));
    const panel = await screen.findByTestId("chat-composer-upload-status");
    const input = screen.getByTestId("chat-composer-input");
    expect(panel.compareDocumentPosition(input)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    await userEvent.click(screen.getByRole("button", { name: "Adicionar" }));
    expect(picker).toHaveBeenCalledOnce();
    act(() => attach("b.pdf"));
    await screen.findByText("b.pdf");
    expect(screen.queryByRole("button", { name: "Adicionar" })).toBeNull();
  });

  it("stay under the text, with no preview, in the current look", async () => {
    setRedesign(false);
    renderComposer();
    act(() => attach("a.pdf"));
    const panel = await screen.findByTestId("chat-composer-upload-status");
    const input = screen.getByTestId("chat-composer-input");
    expect(panel.compareDocumentPosition(input)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(panel.querySelector(".composer-file")).toBeNull();
  });
});

describe("the priority dialog", () => {
  const open = () =>
    render(
      <MessagePriorityDialog
        intent={standardPriorityIntent}
        anchorRef={createRef()}
        onCancel={vi.fn()}
        onApply={vi.fn()}
      />,
    );

  it("says what each choice does without changing its name", async () => {
    open();
    const urgent = screen.getByRole("radio", { name: "Urgente" });
    expect(urgent).toHaveAccessibleDescription("Pode pedir confirmação");
    expect(screen.getByRole("radio", { name: "Padrão" })).toHaveAccessibleDescription(
      "Sem destaque",
    );
    await userEvent.click(urgent);
    expect(
      screen.getByRole("checkbox", { name: "Solicitar confirmação" }),
    ).toHaveAccessibleDescription("cada pessoa confirma o recebimento");
  });

  it("keeps the bare choices in the current look", async () => {
    setRedesign(false);
    open();
    const urgent = screen.getByRole("radio", { name: "Urgente" });
    expect(urgent).not.toHaveAttribute("aria-describedby");
    await userEvent.click(urgent);
    expect(screen.queryByText("cada pessoa confirma o recebimento")).toBeNull();
  });
});
