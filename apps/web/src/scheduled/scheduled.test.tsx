import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { standardPriorityIntent } from "../chat/messagePriority";
import { ApiRequestError } from "../lib/api";
import { scheduleDisabledReason } from "./scheduleDisabledReason";
import { SchedulePicker } from "./SchedulePicker";
import { ScheduledStrip } from "./ScheduledStrip";
import type { ScheduledMessage } from "./scheduledApi";
import {
  scheduledErrorMessage,
  useScheduledMessages,
  type ScheduledMessages,
} from "./useScheduledMessages";

const api = vi.hoisted(() => ({
  listScheduled: vi.fn(),
  createScheduled: vi.fn(),
  updateScheduled: vi.fn(),
  cancelScheduled: vi.fn(),
  sendScheduledNow: vi.fn(),
}));
vi.mock("./scheduledApi", () => api);

const wednesday = new Date(2026, 11, 23, 10, 15);

function item(id: string, sendAt: Date, extra: Partial<ScheduledMessage> = {}): ScheduledMessage {
  return {
    id,
    bodyText: id,
    bodyFormat: "v3",
    priority: "standard",
    sendAt,
    status: "scheduled",
    ...extra,
  };
}

describe("SchedulePicker", () => {
  it("schedules with one click on a suggested time", () => {
    const onPick = vi.fn();
    render(
      <SchedulePicker now={wednesday} confirmLabel="Agendar" onPick={onPick} onCancel={() => {}} />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /^Amanhã, quinta-feira, 24 de dezembro, às 09:00$/ }),
    );
    expect(onPick).toHaveBeenCalledWith(new Date(2026, 11, 24, 9, 0));
  });

  it("reads a custom time back in words, and refuses one in the past only once confirmed", () => {
    const onPick = vi.fn();
    render(
      <SchedulePicker now={wednesday} confirmLabel="Agendar" onPick={onPick} onCancel={() => {}} />,
    );
    expect(screen.getByText("Será enviada amanhã às 09:00.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Data"), { target: { value: "2026-12-23" } });
    fireEvent.change(screen.getByLabelText("Hora"), { target: { value: "08:00" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Agendar" }));
    expect(screen.getByRole("alert")).toHaveTextContent("pelo menos 1 minuto");
    expect(onPick).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Hora"), { target: { value: "19:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Agendar" }));
    expect(onPick).toHaveBeenCalledWith(new Date(2026, 11, 23, 19, 30));
  });
});

describe("scheduleDisabledReason", () => {
  const base = {
    canSend: true,
    attachments: false,
    reply: null as unknown,
    reference: "idle",
    priority: standardPriorityIntent,
  };
  it.each([
    [{}, undefined],
    [{ canSend: false }, "Escreva a mensagem para agendar"],
    [{ attachments: true }, "Mensagens com anexos não podem ser agendadas"],
    [{ reply: { id: "m" } }, "Respostas e citações não podem ser agendadas"],
    [{ reference: "ready" }, "Respostas e citações não podem ser agendadas"],
    [
      {
        priority: { ...standardPriorityIntent, priority: "urgent", acknowledgementRequired: true },
      },
      "Confirmação de leitura e lembretes não podem ser agendados",
    ],
  ] as const)("%o → %s", (change, reason) => {
    expect(scheduleDisabledReason({ ...base, ...change } as typeof base)).toBe(reason);
  });
});

describe("ScheduledStrip", () => {
  const stub = (items: ScheduledMessage[]): ScheduledMessages => ({
    items,
    error: null,
    clearError: vi.fn(),
    schedule: vi.fn(),
    update: vi.fn(),
    cancel: vi.fn(),
    sendNow: vi.fn(),
  });
  const soon = new Date(Date.now() + 26 * 3600_000);

  it("says nothing when nothing is scheduled", () => {
    const { container } = render(
      <ScheduledStrip conversationName="Projetos" scheduled={stub([])} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("names the next send, and counts the rest", () => {
    render(
      <ScheduledStrip
        conversationName="Projetos"
        scheduled={stub([item("a", soon), item("b", soon)])}
      />,
    );
    expect(screen.getByText(/^2 mensagens agendadas\. A próxima sai .+\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ver todas" })).toBeInTheDocument();
  });

  it("puts a failed message first", () => {
    render(
      <ScheduledStrip
        conversationName="Projetos"
        scheduled={stub([
          item("a", soon),
          item("b", soon, { status: "failed", failureReason: "no_access" }),
        ])}
      />,
    );
    expect(screen.getByTestId("scheduled-strip")).toHaveTextContent(
      "1 mensagem agendada não foi enviada.",
    );
  });
});

describe("useScheduledMessages", () => {
  beforeEach(() => {
    Object.values(api).forEach((fn) => fn.mockReset());
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the list in time order and adds what was just scheduled", async () => {
    const later = item("later", new Date(Date.now() + 50 * 3600_000));
    api.listScheduled.mockResolvedValue([later]);
    const sooner = item("sooner", new Date(Date.now() + 3600_000));
    api.createScheduled.mockResolvedValue(sooner);
    const { result } = renderHook(() => useScheduledMessages("channel", "c1"));
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(() =>
      result.current.schedule({
        bodyText: "x",
        bodyFormat: "v3",
        priority: "standard",
        sendAt: sooner.sendAt,
      }),
    );
    expect(result.current.items.map((i) => i.id)).toEqual(["sooner", "later"]);
    expect(api.createScheduled).toHaveBeenCalledWith(
      "channel",
      "c1",
      expect.objectContaining({ bodyText: "x" }),
    );
  });

  it("shows why a change failed and reads the list again", async () => {
    api.listScheduled.mockResolvedValue([item("a", new Date(Date.now() + 3600_000))]);
    api.sendScheduledNow.mockRejectedValue(
      new ApiRequestError(409, "scheduled_message_sending", "x"),
    );
    const { result } = renderHook(() => useScheduledMessages("dm", "d1"));
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    let ok = true;
    await act(async () => {
      ok = await result.current.sendNow("a");
    });
    expect(ok).toBe(false);
    expect(result.current.error).toBe("Esta mensagem está sendo enviada agora.");
    await waitFor(() => expect(api.listScheduled).toHaveBeenCalledTimes(2));
  });

  it("reads the list again a few seconds after the next one is due", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.listScheduled.mockResolvedValue([item("a", new Date(Date.now() + 60_000))]);
    renderHook(() => useScheduledMessages("channel", "c1"));
    await waitFor(() => expect(api.listScheduled).toHaveBeenCalledTimes(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(67_000);
    });
    expect(api.listScheduled).toHaveBeenCalledTimes(2);
  });

  it("explains the server's refusals in plain words", () => {
    expect(scheduledErrorMessage(new ApiRequestError(409, "scheduled_limit_reached", ""))).toMatch(
      /100 mensagens/,
    );
    expect(scheduledErrorMessage(new ApiRequestError(403, "malicious_url", ""))).toMatch(
      /link bloqueado/,
    );
    expect(scheduledErrorMessage(new ApiRequestError(404, "not_found", ""))).toMatch(
      /não existe mais/,
    );
    expect(scheduledErrorMessage(new Error("offline"))).toMatch(/Tente de novo/);
  });
});
