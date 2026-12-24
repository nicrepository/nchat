/**
 * What's New content (issue #1362): one edition per release that announces
 * something, written for the people using nChat, not as release notes.
 *
 * Media lives next to this file and ships in the bundle — no external URL, so
 * the page's CSP stays `self` — and this module is only loaded when an edition
 * is about to be shown. Keep each edition's media small (target ≤ 1.5 MB in
 * total): short muted loops, images as WebP.
 */
import markUnreadMp4 from "./media/mark-unread.mp4";
import markUnreadPoster from "./media/mark-unread-poster.webp";
import markUnreadWebm from "./media/mark-unread.webm";
import pdfScrollMp4 from "./media/pdf-scroll.mp4";
import pdfScrollPoster from "./media/pdf-scroll-poster.webp";
import pdfScrollWebm from "./media/pdf-scroll.webm";
import scheduleMp4 from "./media/schedule-message.mp4";
import schedulePoster from "./media/schedule-message-poster.webp";
import scheduleWebm from "./media/schedule-message.webm";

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
  seq: 1,
  version: "1.6.0",
  items: [
    {
      title: "Agende o envio de uma mensagem",
      body: "Escreva agora e escolha quando ela sai: clique no relógio ao lado de Enviar. As agendadas aparecem acima da caixa de texto, para enviar antes, reagendar, editar ou excluir.",
      media: {
        kind: "video",
        sources: [
          { src: scheduleMp4, type: "video/mp4" },
          { src: scheduleWebm, type: "video/webm" },
        ],
        poster: schedulePoster,
        alt: "Mensagem escrita no canal e agendada para amanhã às 09:00 pelo relógio ao lado de Enviar; a faixa acima da caixa de texto confirma o horário.",
      },
    },
    {
      title: "Marque uma conversa como não lida",
      body: "Em Mais ações de uma mensagem, escolha Marcar como não lida. A conversa volta a contar como nova a partir dali, em todos os seus aparelhos.",
      media: {
        kind: "video",
        sources: [
          { src: markUnreadMp4, type: "video/mp4" },
          { src: markUnreadWebm, type: "video/webm" },
        ],
        poster: markUnreadPoster,
        alt: "Menu Mais ações de uma mensagem com a opção Marcar como não lida; depois o separador Novas mensagens aparece acima dela.",
      },
    },
    {
      title: "Leia PDFs rolando as páginas",
      body: "A prévia de um PDF mostra as páginas em sequência: role com o mouse, o trackpad ou o dedo, e use as setas para pular de página.",
      media: {
        kind: "video",
        sources: [
          { src: pdfScrollMp4, type: "video/mp4" },
          { src: pdfScrollWebm, type: "video/webm" },
        ],
        poster: pdfScrollPoster,
        alt: "Prévia de um relatório em PDF rolando da página 1 até a página 3, com o indicador de página no topo.",
      },
    },
  ],
};
