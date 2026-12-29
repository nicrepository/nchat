import { useAppearance } from "../redesign/useAppearance";
import DeviceSettingsMenu, { type DeviceSettingsProps } from "./DeviceSettingsMenu";

export interface CallControlProps {
  microphoneEnabled: boolean;
  cameraEnabled: boolean;
  screenShareEnabled: boolean;
  pendingControl: "microphone" | "camera" | "screen-share" | null;
  onMicrophone: () => unknown;
  onCamera: () => unknown;
  onScreenShare: () => unknown;
  onEnd: () => unknown;
  /**
   * Device selection (issue #755). Optional so every existing fixture that
   * builds a CallControlProps without it keeps working unchanged — the two
   * real call sites (CallSessionProvider, DedicatedCallPage) always pass it.
   * Omitted entirely hides the trigger, never renders it disabled/broken.
   */
  devices?: DeviceSettingsProps;
}

export default function CallControls({
  microphoneEnabled,
  cameraEnabled,
  screenShareEnabled,
  pendingControl,
  onMicrophone,
  onCamera,
  onScreenShare,
  onEnd,
  devices,
}: CallControlProps) {
  return (
    <div className="call-presentation__controls" aria-label="Controles da chamada">
      <Control
        label={microphoneEnabled ? "Desativar microfone" : "Ativar microfone"}
        caption={microphoneEnabled ? "Microfone" : "Sem microfone"}
        icon={microphoneEnabled ? "mic" : "mic_off"}
        pressed={microphoneEnabled}
        look={microphoneEnabled ? undefined : "off"}
        disabled={pendingControl === "microphone"}
        onClick={onMicrophone}
      />
      <Control
        label={cameraEnabled ? "Desativar câmera" : "Ativar câmera"}
        caption={cameraEnabled ? "Câmera" : "Sem câmera"}
        icon={cameraEnabled ? "videocam" : "videocam_off"}
        pressed={cameraEnabled}
        look={cameraEnabled ? undefined : "off"}
        disabled={pendingControl === "camera"}
        onClick={onCamera}
      />
      <Control
        label={screenShareEnabled ? "Parar compartilhamento de tela" : "Compartilhar tela"}
        caption={screenShareEnabled ? "Parar" : "Tela"}
        icon={screenShareEnabled ? "stop_screen_share" : "screen_share"}
        pressed={screenShareEnabled}
        look={screenShareEnabled ? "sharing" : undefined}
        disabled={pendingControl === "screen-share"}
        onClick={onScreenShare}
      />
      {devices && <DeviceSettingsMenu {...devices} />}
      <Control
        label="Encerrar chamada"
        caption="Encerrar"
        icon="call_end"
        look="danger"
        onClick={onEnd}
      />
    </div>
  );
}

/**
 * The redesign writes each control's name, and its state when it is off, under
 * the icon. What is written opens the accessible name, so that someone who
 * speaks to the computer can say what they read.
 */
function Control({
  label,
  caption,
  icon,
  pressed,
  disabled,
  look,
  onClick,
}: {
  label: string;
  caption: string;
  icon: string;
  pressed?: boolean;
  disabled?: boolean;
  look?: "off" | "sharing" | "danger";
  onClick: () => unknown;
}) {
  const { redesign } = useAppearance();
  const named = label.toLowerCase().includes(caption.toLowerCase());
  return (
    <button
      type="button"
      className={`call-presentation__control${look ? ` call-presentation__control--${look}` : ""}`}
      aria-label={redesign && !named ? `${caption}. ${label}` : label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="material-symbols-outlined" aria-hidden="true">
        {icon}
      </span>
      {redesign && <span className="call-presentation__caption">{caption}</span>}
    </button>
  );
}
