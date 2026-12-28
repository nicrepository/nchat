import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRedesign } from "../redesign/appearance";
import ActiveDirectCallBar from "./ActiveDirectCallBar";
import type { CallControlProps } from "./CallControls";
import DedicatedCallStage from "./DedicatedCallStage";
import IncomingCallPopup from "./IncomingCallPopup";
import OutgoingCallPopup from "./OutgoingCallPopup";

beforeEach(() => setRedesign(true));
afterEach(() => {
  cleanup();
  setRedesign(false);
});

const controls = (over: Partial<CallControlProps> = {}): CallControlProps => ({
  microphoneEnabled: true,
  cameraEnabled: true,
  screenShareEnabled: false,
  pendingControl: null,
  onMicrophone: vi.fn(),
  onCamera: vi.fn(),
  onScreenShare: vi.fn(),
  onEnd: vi.fn(),
  devices: {
    mediaDevices: { audioinput: [], audiooutput: [], videoinput: [] },
    activeDeviceId: {},
    devicePendingKinds: [],
    deviceError: null,
    audioOutputSupported: true,
    onSwitch: vi.fn(),
  } as unknown as CallControlProps["devices"],
  ...over,
});

function stage(over: Partial<Parameters<typeof DedicatedCallStage>[0]> = {}) {
  return (
    <DedicatedCallStage
      title="Equipe"
      status="connected"
      participantCount={1}
      participants={[
        { identity: "ana", displayName: "Ana Prado", hasVideo: false, hasAudio: true },
      ]}
      controls={controls()}
      onMinimize={vi.fn()}
      hasLocalVideo={false}
      localSeed="me"
      localDisplayName="Você"
      localInitials="V"
      resourceCall
      {...over}
    />
  );
}

describe("ringing", () => {
  it("warns that answering a video call turns the camera on", () => {
    render(<IncomingCallPopup name="Ana" callType="video" onAccept={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByText("Sua câmera liga ao atender")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Atender com câmera a chamada de vídeo de Ana" }),
    ).toHaveTextContent("Atender");
  });

  it("does not speak of the camera on a voice call, nor before the call can be answered", () => {
    const props = { name: "Ana", onAccept: vi.fn(), onReject: vi.fn() };
    const { rerender } = render(<IncomingCallPopup {...props} callType="audio" />);
    expect(screen.queryByText(/câmera/)).not.toBeInTheDocument();
    rerender(<IncomingCallPopup {...props} callType="video" identityStatus="loading" />);
    expect(screen.queryByText(/câmera/)).not.toBeInTheDocument();
  });

  it("shows the kind of an outgoing call with an icon too", () => {
    render(<OutgoingCallPopup name="Ana" callType="video" onCancel={vi.fn()} />);
    expect(screen.getByText("videocam")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("the call screen", () => {
  it("writes each control's name, which opens the accessible name", () => {
    render(stage({ controls: controls({ microphoneEnabled: false, cameraEnabled: false }) }));
    for (const [caption, action] of [
      ["Sem microfone", "Ativar microfone"],
      ["Sem câmera", "Ativar câmera"],
      ["Tela", "Compartilhar tela"],
      ["Ajustes", "Configurações de áudio e vídeo"],
      ["Encerrar", "Encerrar chamada"],
    ]) {
      const button = screen.getByText(caption).closest("button")!;
      const name = button.getAttribute("aria-label")!;
      expect(name.toLowerCase()).toContain(caption.toLowerCase());
      expect(name).toContain(action);
    }
  });

  it("keeps the controls and says the call goes on while it reconnects", () => {
    render(stage({ status: "reconnecting" }));
    expect(screen.getByRole("status")).toHaveTextContent("Reconectando… Você continua na chamada.");
    expect(screen.getByRole("button", { name: "Encerrar chamada" })).toBeEnabled();
  });

  it("counts one person in the singular and says since when", () => {
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    render(stage({ startedAt }));
    expect(screen.getByRole("banner")).toHaveTextContent(/1 participante, 01:0\d/);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("explains a failure and lets the person try again", async () => {
    const onRetry = vi.fn();
    const { rerender } = render(stage({ status: "failed", onRetry }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Verifique sua rede e a permissão do microfone.");
    await userEvent.click(within(alert).getByRole("button", { name: "Tentar novamente" }));
    expect(onRetry).toHaveBeenCalledOnce();
    rerender(stage({ status: "failed", error: "Permissão negada." }));
    expect(screen.getByRole("alert")).toHaveTextContent("Permissão negada.");
    expect(screen.queryByRole("button", { name: "Tentar novamente" })).not.toBeInTheDocument();
  });

  it("says who is speaking with an icon and a word", () => {
    render(stage({ activeSpeakerId: "ana" }));
    const speaking = screen.getByRole("img", { name: "Ana Prado está falando" });
    expect(speaking).toHaveTextContent("graphic_eq");
    expect(speaking).toHaveTextContent("falando");
  });

  it("closes the settings by its own button and gives the focus back", async () => {
    render(stage());
    const trigger = screen.getByRole("button", { name: /^Ajustes/ });
    await userEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: "Configurações de áudio e vídeo" });
    await userEvent.click(within(panel).getByRole("button", { name: "Fechar ajustes" }));
    expect(panel).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

it("the bar of a call shows how to open it", () => {
  render(
    <ActiveDirectCallBar
      title="Chamada de voz — Ana"
      startedAt={new Date().toISOString()}
      peerUserId="ana"
      peerName="Ana"
      microphoneEnabled
      microphonePending={false}
      onToggleMicrophone={vi.fn()}
      onLeave={vi.fn()}
      onOpenFullCall={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: /^Abrir chamada/ })).toHaveTextContent("Abrir chamada");
});
