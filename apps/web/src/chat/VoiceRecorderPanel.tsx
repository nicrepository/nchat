/**
 * Composer UI for the voice-recorder state machine (issue #670).
 *
 * Renders nothing at `idle` — ChatComposer shows its ordinary editor then.
 * Every other phase replaces the editor with exactly this panel, so the two
 * inputs (typing, recording) are never both live at once.
 */

import ComposerButton from "./ComposerButton";
import AudioPlayer from "./AudioPlayer";
import { formatTime } from "./audioTimeFormat";
import type { VoiceRecorderControls, VoiceRecorderPhase } from "./useVoiceRecorder";

function Icon({ name }: { name: string }) {
  return (
    <span className="material-symbols-outlined" aria-hidden="true">
      {name}
    </span>
  );
}

/**
 * The phase the panel draws. A recording under review whose send is still
 * open in a previous instance of the composer (issue #929) — the composer
 * was remounted mid-send — is shown exactly as the instance that sent it
 * shows it: going out, not sendable again.
 */
function displayedPhase(phase: VoiceRecorderPhase, sendPending: boolean | undefined) {
  return phase === "reviewing" && sendPending ? "uploading" : phase;
}

export default function VoiceRecorderPanel({
  recorder,
  sendPending,
}: {
  recorder: VoiceRecorderControls;
  /** A send of the recording under review is still open elsewhere — see displayedPhase. */
  sendPending?: boolean;
}) {
  const { elapsedMs, previewUrl, error } = recorder;
  const phase = displayedPhase(recorder.phase, sendPending);

  if (phase === "idle") return null;

  return (
    <div
      className="chat-msg-area__voice-recorder"
      role="group"
      aria-label="Gravação de mensagem de voz"
      data-testid="chat-voice-recorder"
    >
      {phase === "requesting_permission" && (
        <p className="chat-msg-area__voice-status" role="status">
          Aguardando permissão do microfone…
        </p>
      )}

      {phase === "denied" && (
        <>
          <p className="chat-msg-area__voice-status" role="alert">
            Permissão de microfone negada. Permita o acesso ao microfone nas configurações do
            navegador para gravar uma mensagem de voz.
          </p>
          <ComposerButton
            type="button"
            className="chat-msg-area__voice-btn"
            aria-label="Fechar"
            data-testid="chat-voice-close"
            onClick={recorder.discard}
          >
            <Icon name="close" />
          </ComposerButton>
        </>
      )}

      {(phase === "recording" || phase === "paused") && (
        <RecordingControls recorder={recorder} live={phase === "recording"} />
      )}

      {phase === "reviewing" && (
        <>
          <AudioPlayer
            controlButton={ComposerButton}
            label="Pré-visualização da gravação"
            src={previewUrl}
            loading={false}
            failed={false}
            onRequestLoad={() => undefined}
            durationHint={elapsedMs / 1000}
            testIdPrefix="chat-voice-preview"
          />
          <ComposerButton
            type="button"
            className="chat-msg-area__voice-btn"
            aria-label="Descartar gravação"
            data-testid="chat-voice-discard"
            onClick={recorder.discard}
          >
            <Icon name="delete" />
          </ComposerButton>
          <ComposerButton
            type="button"
            className="chat-msg-area__voice-btn chat-msg-area__voice-btn--primary"
            aria-label="Enviar mensagem de voz"
            data-testid="chat-voice-send"
            onClick={recorder.send}
          >
            <Icon name="send" />
          </ComposerButton>
        </>
      )}

      <RecordingStatus phase={phase} recorder={recorder} />
      {phase === "reviewing" && error && (
        <p className="chat-msg-area__voice-status" role="alert" data-testid="chat-voice-error">
          {error}
        </p>
      )}
    </div>
  );
}

function RecordingControls({ recorder, live }: { recorder: VoiceRecorderControls; live: boolean }) {
  return (
    <>
      <span
        className={`chat-msg-area__voice-dot${live ? " chat-msg-area__voice-dot--live" : ""}`}
        aria-hidden="true"
      />
      <span className="chat-msg-area__voice-elapsed" data-testid="chat-voice-elapsed">
        {formatTime(recorder.elapsedMs / 1000)}
      </span>
      <ComposerButton
        type="button"
        className="chat-msg-area__voice-btn"
        aria-label="Descartar gravação"
        data-testid="chat-voice-discard"
        onClick={recorder.discard}
      >
        <Icon name="delete" />
      </ComposerButton>
      <ComposerButton
        type="button"
        className="chat-msg-area__voice-btn"
        aria-label={live ? "Pausar gravação" : "Retomar gravação"}
        data-testid="chat-voice-pauseresume"
        onClick={live ? recorder.pause : recorder.resume}
      >
        <Icon name={live ? "pause" : "fiber_manual_record"} />
      </ComposerButton>
      <ComposerButton
        type="button"
        className="chat-msg-area__voice-btn chat-msg-area__voice-btn--primary"
        aria-label="Parar gravação e revisar"
        data-testid="chat-voice-stop"
        onClick={recorder.stop}
      >
        <Icon name="check" />
      </ComposerButton>
    </>
  );
}

function RecordingStatus({
  phase,
  recorder,
}: {
  phase: VoiceRecorderPhase;
  recorder: VoiceRecorderControls;
}) {
  const { error, uploadProgress } = recorder;
  return (
    <>
      {phase === "uploading" && (
        <p className="chat-msg-area__voice-status" role="status">
          Enviando mensagem de voz…
          {uploadProgress &&
            ` ${Math.floor((uploadProgress.loaded / uploadProgress.total) * 100)}%`}
        </p>
      )}
      {phase === "failed" && (
        <>
          <p className="chat-msg-area__voice-status" role="alert" data-testid="chat-voice-error">
            {error ?? "Não foi possível gravar a mensagem de voz."}
          </p>
          <ComposerButton
            type="button"
            className="chat-msg-area__voice-btn"
            aria-label="Fechar"
            data-testid="chat-voice-close"
            onClick={recorder.discard}
          >
            <Icon name="close" />
          </ComposerButton>
        </>
      )}
    </>
  );
}
