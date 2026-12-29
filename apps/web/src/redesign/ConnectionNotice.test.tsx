import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  _resetChatSocket,
  acquireChatSocket,
  MAX_CONSECUTIVE_FAILURES,
  RECONNECT_MAX_DELAY_MS,
  type ChatSocketHandle,
} from "../chat/chatSocket";
import { clearTokens, setTokens } from "../lib/authSession";
import { setRedesign } from "./appearance";
import { CONNECTION_NOTICE_DELAY_MS, nextConnectionIssue } from "./connection";
import { ConnectionNotice } from "./ConnectionNotice";

// The real socket over a transport the test opens and closes by hand.
class Transport {
  static OPEN = 1;
  static all: Transport[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor() {
    Transport.all.push(this);
  }
  send() {}
  close(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const last = () => Transport.all.at(-1)!;
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const drop = (code?: number) => act(() => last().close(code));
const connect = () => act(() => last().onopen?.());
const online = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);

/** Fails every quick retry, until the socket says it gave up. */
function giveUp() {
  for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
    drop();
    if (i < MAX_CONSECUTIVE_FAILURES - 1) wait(RECONNECT_MAX_DELAY_MS);
  }
}

let handle: ChatSocketHandle;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("WebSocket", Transport);
  Transport.all = [];
  setTokens("token");
  _resetChatSocket(() => 0);
  setRedesign(true);
  handle = acquireChatSocket({});
});

afterEach(() => {
  handle.release();
  _resetChatSocket();
  setRedesign(false);
  clearTokens();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("nextConnectionIssue", () => {
  const up = { online: true, refused: false };
  it.each([
    [null, "connecting", up, null],
    [null, "reconnecting", up, "reconnecting"],
    ["reconnecting", "connecting", up, "reconnecting"],
    ["reconnecting", "failed", up, "failed"],
    ["failed", "reconnecting", up, "failed"],
    ["failed", "failed", { online: true, refused: true }, "refused"],
    ["failed", "disconnected", { online: false, refused: false }, "offline"],
    ["offline", "disconnected", up, null],
    ["failed", "connected", up, null],
  ] as const)("%s, then %s with %o, is %s", (previous, status, context, expected) => {
    expect(nextConnectionIssue(previous, status, context)).toBe(expected);
  });
});

describe("ConnectionNotice", () => {
  it("says nothing about a short drop", () => {
    render(<ConnectionNotice />);
    connect();
    drop();
    wait(CONNECTION_NOTICE_DELAY_MS - 500);
    connect();
    wait(CONNECTION_NOTICE_DELAY_MS);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("says it is reconnecting, then goes when the connection is back", () => {
    render(<ConnectionNotice />);
    connect();
    drop();
    wait(CONNECTION_NOTICE_DELAY_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Reconectando automaticamente");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    connect();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("offers one new attempt after giving up, and does not change on the socket's own probes", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<ConnectionNotice />);
    giveUp();
    const retry = screen.getByRole("button", { name: "Tentar agora" });
    wait(RECONNECT_MAX_DELAY_MS);
    expect(retry).toBeInTheDocument();
    drop();

    const before = Transport.all.length;
    await user.dblClick(retry);
    expect(Transport.all).toHaveLength(before + 1);
    expect(screen.getByRole("status")).toHaveTextContent("Reconectando");
    expect(screen.getByTestId("connection-notice")).toHaveFocus();
  });

  it("offers no attempt when the server refused the session", () => {
    render(<ConnectionNotice />);
    connect();
    drop(1008);
    wait(CONNECTION_NOTICE_DELAY_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Recarregue a página");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("names the missing network when the device is offline", () => {
    render(<ConnectionNotice />);
    connect();
    online(false);
    drop();
    wait(CONNECTION_NOTICE_DELAY_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Sem internet");
  });

  it("does not exist in the current look", () => {
    setRedesign(false);
    const { container } = render(<ConnectionNotice />);
    giveUp();
    expect(container).toBeEmptyDOMElement();
  });
});
