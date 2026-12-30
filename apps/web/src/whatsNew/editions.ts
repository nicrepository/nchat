/**
 * What's New content (issue #1362): one edition per release that announces
 * something, written for the people using nChat, not as release notes.
 *
 * Media lives next to this file and ships in the bundle — no external URL, so
 * the page's CSP stays `self` — and this module is only loaded when an edition
 * is about to be shown. Keep each edition's media small (target ≤ 1.5 MB in
 * total): short muted loops, images as WebP.
 */
import documentMp4 from "./media/document-preview.mp4";
import documentPoster from "./media/document-preview-poster.webp";
import documentWebm from "./media/document-preview.webm";
import failedMp4 from "./media/failed-message.mp4";
import failedPoster from "./media/failed-message-poster.webp";
import failedWebm from "./media/failed-message.webm";
import favoritesMp4 from "./media/favorites-search.mp4";
import favoritesPoster from "./media/favorites-search-poster.webp";
import favoritesWebm from "./media/favorites-search.webm";
import newLookMp4 from "./media/new-look.mp4";
import newLookPoster from "./media/new-look-poster.webp";
import newLookWebm from "./media/new-look.webm";

export type WhatsNewMedia =
  | { kind: "image"; src: string; alt: string }
  | {
      kind: "video";
      sources: ReadonlyArray<{ src: string; type: string }>;
      poster: string;
      alt: string;
    };

export interface WhatsNewItem {
  title: string;
  body: string;
  media?: WhatsNewMedia;
}

export interface WhatsNewEdition {
  seq: number;
  version: string;
  items: ReadonlyArray<WhatsNewItem>;
}

// MP4 (H.264) first: every current browser plays it, and for screen recordings
// it is smaller than VP9 at the same sharpness. WebM stays as the fallback.
export const LATEST_EDITION: WhatsNewEdition = {
  seq: 2,
  version: "1.7.0",
  items: [
    {
      title: "O nChat está de cara nova",
      body: "As suas mensagens ficam à direita e as recebidas, à esquerda. Em Perfil, na parte Aparência, escolha claro, escuro ou igual ao sistema. Se preferir, volte ao visual anterior por ali.",
      media: {
        kind: "video",
        sources: [
          { src: newLookMp4, type: "video/mp4" },
          { src: newLookWebm, type: "video/webm" },
        ],
        poster: newLookPoster,
        alt: "Canal no visual novo, com as mensagens enviadas à direita; no perfil a pessoa escolhe o tema Escuro e a mesma conversa aparece escura.",
      },
    },
    {
      title: "Veja o documento antes de enviar",
      body: "Ao anexar um PDF ou documento, a primeira página aparece na caixa de texto. E Agendar envio, ao lado de Enviar, agora aceita mensagens com arquivos, resposta e prioridade.",
      media: {
        kind: "video",
        sources: [
          { src: documentMp4, type: "video/mp4" },
          { src: documentWebm, type: "video/webm" },
        ],
        poster: documentPoster,
        alt: "Relatório em PDF anexado com a prévia da primeira página acima da caixa de texto; depois a mensagem é agendada para amanhã com o arquivo.",
      },
    },
    {
      title: "Mensagem que não saiu não se perde",
      body: "Se a conexão cair na hora de enviar, a mensagem fica na conversa com o motivo ao lado. É só tentar novamente, editar ou excluir.",
      media: {
        kind: "video",
        sources: [
          { src: failedMp4, type: "video/mp4" },
          { src: failedWebm, type: "video/webm" },
        ],
        poster: failedPoster,
        alt: "Mensagem que não saiu por falta de conexão continua na conversa; depois de Tentar novamente ela aparece enviada.",
      },
    },
    {
      title: "Encontre o que você guardou",
      body: "Os favoritos agora têm busca, com ou sem acento, e filtros para ver só canais, só diretas e grupos, ou só mensagens com anexo.",
      media: {
        kind: "video",
        sources: [
          { src: favoritesMp4, type: "video/mp4" },
          { src: favoritesWebm, type: "video/webm" },
        ],
        poster: favoritesPoster,
        alt: "Busca pela palavra orcamento nos favoritos encontra duas mensagens; com o filtro Com anexo fica só a que tem arquivo.",
      },
    },
  ],
};
