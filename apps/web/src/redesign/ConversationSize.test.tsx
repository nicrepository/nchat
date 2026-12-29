/** People and availability under the conversation's name (issue #1394). */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  invalidateConversationDetails,
  invalidateOpenConversationDetails,
} from "../chat/detailsInvalidation";
import type { PresenceState, TargetPresence } from "../chat/presence";
import { ConversationSize, sizeDelayMs } from "./ConversationSize";

const mocks = vi.hoisted(() => ({
  channel: vi.fn(),
  group: vi.fn(),
  presence: { entries: new Map(), covered: false } as TargetPresence,
}));

vi.mock("../chat/chatApi", () => ({
  fetchChannelDetails: mocks.channel,
  fetchGroupDetails: mocks.group,
}));
vi.mock("../chat/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat/presence")>()),
  usePresenceTarget: () => mocks.presence,
}));

/** Each test has conversations of its own: the answers outlive a mount. */
let test = 0;
const id = (name: string) => `${name}-${test}`;

function present(...states: PresenceState[]) {
  mocks.presence = {
    covered: true,
    entries: new Map(
      states.map((state, i) => [`u-${i}`, { state, updatedAt: { secondMs: 0, nanosecond: 0 } }]),
    ) as TargetPresence["entries"],
  };
}

const channel = (name: string) => (
  <ConversationSize kind="channel" id={id(name)} fallback="Canal público" />
);
const settle = () => act(() => vi.advanceTimersByTimeAsync(sizeDelayMs));

beforeEach(() => {
  test += 1;
  vi.useFakeTimers();
  mocks.channel.mockReset().mockResolvedValue({ memberCount: 12 });
  mocks.group.mockReset().mockResolvedValue({ participantCount: 6 });
  mocks.presence = { entries: new Map(), covered: false };
});
afterEach(() => vi.useRealTimers());

describe("ConversationSize", () => {
  it("says the kind until the answer, then the people and who is available", async () => {
    present("online", "dnd", "away", "online", "offline", "busy");
    const { container } = render(channel("a"));
    expect(container).toHaveTextContent("Canal público");
    expect(mocks.channel).not.toHaveBeenCalled();
    await settle();
    expect(container).toHaveTextContent("12 membros, 2 disponíveis");
  });

  it("counts a group's participants, and leaves availability out while it is unknown", async () => {
    const { container } = render(<ConversationSize kind="dm" id={id("g")} fallback="Grupo" />);
    await settle();
    expect(container.textContent).toBe("6 participantes");
    expect(mocks.channel).not.toHaveBeenCalled();
  });

  it.each([
    [1, ["online"], "1 membro, 1 disponível"],
    [2, [], "2 membros, 0 disponíveis"],
    // Readers of a public channel who never joined it.
    [1, ["online", "online"], "1 membro"],
    [0, ["online"], "Canal público"],
  ] as const)("with %i members and %j says %s", async (memberCount, states, text) => {
    mocks.channel.mockResolvedValue({ memberCount });
    present(...states);
    const { container } = render(channel("a"));
    await settle();
    expect(container.textContent).toBe(text);
  });

  it("keeps the kind when the count fails", async () => {
    mocks.channel.mockRejectedValue(new Error("503"));
    render(channel("a"));
    await settle();
    expect(screen.getByText("Canal público")).toBeInTheDocument();
  });

  it("asks nothing for conversations passed through, and once for one visited twice", async () => {
    const { container, rerender } = render(channel("a"));
    rerender(channel("b"));
    rerender(channel("c"));
    await settle();
    expect(mocks.channel.mock.calls.map(([asked]) => asked)).toEqual([id("c")]);

    rerender(channel("a"));
    expect(container).toHaveTextContent("Canal público");
    await settle();
    rerender(channel("c"));
    expect(container).toHaveTextContent("12 membros");
    await settle();
    expect(mocks.channel).toHaveBeenCalledTimes(2);
  });

  it("drops the answer of a conversation already left", async () => {
    let answer: (details: { memberCount: number }) => void = () => {};
    mocks.channel.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { container, rerender } = render(channel("a"));
    await settle();
    rerender(channel("b"));
    await act(async () => answer({ memberCount: 99 }));
    expect(container).toHaveTextContent("Canal público");
    await settle();
    expect(container).toHaveTextContent("12 membros");
  });

  it("asks again when the membership changes or the connection comes back", async () => {
    const { container } = render(channel("a"));
    // The first connection finds nothing known to refresh.
    act(() => invalidateOpenConversationDetails());
    await settle();
    expect(mocks.channel).toHaveBeenCalledTimes(1);

    mocks.channel.mockResolvedValue({ memberCount: 13 });
    act(() => invalidateConversationDetails({ target_type: "channel", target_id: id("other") }));
    await settle();
    expect(mocks.channel).toHaveBeenCalledTimes(1);

    act(() => invalidateConversationDetails({ target_type: "channel", target_id: id("a") }));
    expect(container).toHaveTextContent("12 membros");
    await settle();
    expect(container).toHaveTextContent("13 membros");

    act(() => invalidateOpenConversationDetails());
    await settle();
    expect(mocks.channel).toHaveBeenCalledTimes(3);
  });
});
