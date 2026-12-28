import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import type { Channel } from "../chat/chatTypes";
import { setTokens } from "../lib/authSession";
import { setRedesign } from "../redesign/appearance";
import { useMeetingScheduling } from "./meetingContext";
import MeetingSchedulingProvider from "./MeetingSchedulingProvider";

const network = vi.fn();
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const created = {
  id: "meeting-1",
  status: "scheduled",
  version: 1,
  starts_at: "2027-03-01T13:00:00Z",
  ends_at: "2027-03-01T14:30:00Z",
  timezone: "America/Sao_Paulo",
};

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
beforeEach(() => {
  setTokens("test-token");
  vi.stubGlobal("fetch", network);
  network.mockReset().mockImplementation((url: string) =>
    Promise.resolve(
      url.includes("meeting-candidates")
        ? json({
            items: [
              { user_id: "ana", display_name: "Ana" },
              { user_id: "bia", display_name: "Bia" },
            ],
          })
        : json(created, 201),
    ),
  );
  setRedesign(true);
});
afterEach(() => {
  setRedesign(false);
  vi.unstubAllGlobals();
});

function Opener() {
  const open = useMeetingScheduling();
  return <button onClick={(event) => open?.("channel", "ch", event.currentTarget)}>Abrir</button>;
}

async function open() {
  const view = render(
    <MemoryRouter initialEntries={["/chat/channel/ch"]}>
      <MeetingSchedulingProvider
        userId="me"
        workspaceId="workspace"
        channels={[{ id: "ch", name: "Infra" }] as Channel[]}
        dms={[]}
      >
        <Opener />
      </MeetingSchedulingProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
  await screen.findByRole("checkbox", { name: "Ana" });
  return view;
}

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Agendar reunião" }));
const sent = () =>
  network.mock.calls
    .filter(([, init]) => init.method === "POST")
    .map(([, init]) => JSON.parse(init.body));

describe("scheduling a meeting in the redesign", () => {
  it("sends for the same data exactly what the current look sends", async () => {
    setRedesign(false);
    const current = await open();
    type("Título (obrigatório)", "Planejamento");
    type("Data (obrigatória)", "2027-03-01");
    type("Hora (obrigatória)", "10:00");
    type("Timezone IANA (obrigatória)", "America/Sao_Paulo");
    type("Duração", "custom");
    type("Duração personalizada em minutos", "90");
    type("Quem pode entrar", "conversation_members");
    fireEvent.click(screen.getByRole("checkbox", { name: "Bia" }));
    submit();
    await screen.findByText(/Reunião criada com sucesso/);
    current.unmount();

    setRedesign(true);
    await open();
    type("Título", "Planejamento");
    type("Data", "2027-03-01");
    type("Hora", "10:00");
    fireEvent.click(screen.getByRole("button", { name: "Alterar fuso horário" }));
    type("Fuso horário", "America/Sao_Paulo");
    fireEvent.click(screen.getByRole("radio", { name: "1h30" }));
    fireEvent.click(screen.getByRole("radio", { name: "Quem está na conversa" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Bia" }));
    submit();
    await screen.findByText(/Reunião criada com sucesso/);

    const [before, after] = sent();
    expect(after).toEqual(before);
  });

  it("answers each choice at once: day, end and summary", async () => {
    await open();
    type("Data", "2027-03-01");
    type("Hora", "10:00");
    const days = screen.getByRole("group", { name: "Atalhos de data" });
    expect(within(days).getByRole("button", { name: "Outra data" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("radio", { name: "45 min" }));
    expect(screen.getByText("10:45")).toBeInTheDocument();
    expect(screen.getByText(/1 de mar\..*, 10:00 às 10:45/)).toBeInTheDocument();

    fireEvent.click(within(days).getByRole("button", { name: "Amanhã" }));
    expect(within(days).getByRole("button", { name: "Amanhã" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText("Data")).not.toHaveValue("2027-03-01");

    fireEvent.click(within(days).getByRole("button", { name: "Outra data" }));
    expect(screen.getByLabelText("Data")).toHaveFocus();
  });

  it("puts the error beside its field and the focus on it", async () => {
    await open();
    type("Título", "");
    submit();
    const title = screen.getByLabelText("Título");
    expect(title).toHaveFocus();
    expect(title).toHaveAccessibleDescription(/\S/);

    type("Título", "Daily");
    fireEvent.click(screen.getByRole("radio", { name: "Outra" }));
    type("Duração em minutos", "0");
    submit();
    expect(screen.getByLabelText("Duração em minutos")).toHaveFocus();
    expect(screen.getByLabelText("Duração em minutos")).toBeInvalid();
    expect(sent()).toEqual([]);
  });

  it("asks which one when the hour happens twice", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Alterar fuso horário" }));
    type("Fuso horário", "America/New_York");
    type("Data", "2027-11-07");
    type("Hora", "01:30");
    submit();
    expect(screen.getByLabelText("Este horário acontece duas vezes")).toHaveFocus();
    type("Este horário acontece duas vezes", "later");
    submit();
    await screen.findByText(/Reunião criada com sucesso/);
    expect(sent()[0].starts_at).toBe("2027-11-07T06:30:00Z");
  });

  it("opens the description where it is asked for, and sends it", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Adicionar descrição" }));
    const description = screen.getByLabelText("Descrição (opcional)");
    expect(description).toHaveFocus();
    fireEvent.change(description, { target: { value: "Pauta" } });
    submit();
    await screen.findByText(/Reunião criada com sucesso/);
    expect(sent()[0].description).toBe("Pauta");
  });

  it("counts who was chosen and keeps the draft for later", async () => {
    await open();
    expect(screen.getByText("Ninguém escolhido")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ana" }));
    expect(screen.getByText("1 escolhido")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continuar depois" }));
    fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
    expect(await screen.findByRole("checkbox", { name: "Ana" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: /Convidar todo o canal/ }));
    expect(screen.getByRole("switch", { name: /Convidar todo o canal/ })).toBeChecked();
  });
});
