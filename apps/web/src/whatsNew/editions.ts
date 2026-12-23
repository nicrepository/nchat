/**
 * What's New content (issue #1362): one edition per release that announces
 * something, written for the people using nChat, not as release notes.
 *
 * Media lives next to this file and ships in the bundle — no external URL, so
 * the page's CSP stays `self` — and this module is only loaded when an edition
 * is about to be shown. Keep each edition's media small (target ≤ 1.5 MB in
 * total): short muted loops, images as WebP.
 */
import imageNavigationMp4 from "./media/image-navigation.mp4";
import imageNavigationPoster from "./media/image-navigation-poster.webp";
import imageNavigationWebm from "./media/image-navigation.webm";
import voiceMp3 from "./media/voice-mp3.webp";
import zipAndOffice from "./media/zip-office.webp";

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

export const LATEST_EDITION: WhatsNewEdition = {
  seq: 1,
  version: "1.6.0",
  items: [
    {
      title: "Passe pelas imagens de uma mensagem",
      body: "Quando uma mensagem traz várias imagens, abra uma e avance pelas outras com as setas, o teclado ou deslizando o dedo.",
      media: {
        kind: "video",
        sources: [
          { src: imageNavigationWebm, type: "video/webm" },
          { src: imageNavigationMp4, type: "video/mp4" },
        ],
        poster: imageNavigationPoster,
        alt: "Visualizador de imagens passando da primeira para a segunda imagem de uma mensagem.",
      },
    },
    {
      title: "Áudios baixam em MP3",
      body: "Mensagens de voz e arquivos de áudio são salvos como .mp3 e abrem em qualquer player, no computador ou no celular.",
      media: {
        kind: "image",
        src: voiceMp3,
        alt: "Mensagem de voz com o botão Baixar áudio em destaque.",
      },
    },
    {
      title: "ZIP, Office e planilhas com vínculo",
      body: "ZIPs com projetos e arquivos SAP, documentos do Office dentro de ZIP e planilhas que puxam dados de outra planilha agora podem ser enviados.",
      media: {
        kind: "image",
        src: zipAndOffice,
        alt: "Conversa com um ZIP de projeto SAP e uma planilha do Excel enviados e verificados.",
      },
    },
  ],
};
