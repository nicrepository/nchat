import { useEffect, useState } from "react";

import { AttachmentTextReader } from "./AttachmentTextReader";
import AttachmentViewerShell from "./AttachmentViewerShell";
import { MAX_TEXT_BYTES, parseAttachmentText, type AttachmentText } from "./attachmentText";
import type { AttachmentViewerContextMeta } from "./attachmentViewerMeta";
import type { ChannelAttachment } from "./chatTypes";
import { fetchAttachmentStart } from "./filesApi";

interface Props {
  attachment: ChannelAttachment;
  context?: AttachmentViewerContextMeta;
  onClose: () => void;
}

type Loaded = AttachmentText | "loading" | "failed" | "unreadable";

const PROBLEMS = {
  failed: "Não foi possível carregar o arquivo.",
  unreadable: "Este arquivo não pôde ser lido como texto. Baixe-o para abrir em outro programa.",
};

/** Reads a text file as text, whatever is written in it (issue #1212). */
export default function AttachmentTextViewer({ attachment, context, onClose }: Props) {
  const { loaded, retry } = useAttachmentText(attachment);
  const problem = loaded === "failed" || loaded === "unreadable" ? loaded : null;

  return (
    <AttachmentViewerShell
      titleId={`attachment-text-title-${attachment.id}`}
      title={attachment.filename}
      closeLabel="Fechar visualização"
      attachment={attachment}
      context={context}
      onClose={onClose}
      loading={loaded === "loading"}
      loadingLabel="Carregando texto…"
      error={problem && PROBLEMS[problem]}
      onRetry={problem === "failed" ? retry : undefined}
    >
      {typeof loaded === "object" && <TextOrNothing text={loaded} />}
    </AttachmentViewerShell>
  );
}

function TextOrNothing({ text }: { text: AttachmentText }) {
  if (text.rows.length > 0) return <AttachmentTextReader text={text} />;
  return (
    <div className="attachment-viewer__state">
      <span className="material-symbols-outlined attachment-viewer__state-icon" aria-hidden="true">
        draft
      </span>
      <p className="attachment-viewer__state-text">
        {text.truncated
          ? "O começo deste arquivo não tem texto. Baixe o arquivo para ver o restante."
          : "Este arquivo está vazio."}
      </p>
    </div>
  );
}

function useAttachmentText({ id, size }: ChannelAttachment) {
  const [loaded, setLoaded] = useState<Loaded>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchAttachmentStart(id, MAX_TEXT_BYTES, controller.signal)
      .then((content) => parseAttachmentText(content, content.byteLength < size) ?? "unreadable")
      .catch(() => "failed" as const)
      .then((result) => {
        if (!controller.signal.aborted) setLoaded(result);
      });
    return () => controller.abort();
  }, [id, size, attempt]);

  function retry() {
    setLoaded("loading");
    setAttempt((current) => current + 1);
  }

  return { loaded, retry };
}
