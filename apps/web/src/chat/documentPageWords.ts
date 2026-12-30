import { createContext, useContext } from "react";

/** How the reader calls the pages of the open document. */
export interface DocumentPageWords {
  region: string;
  /** Before a number: "Página 3". */
  name: string;
  goTo: string;
  previous: string;
  next: string;
  fit: string;
  loading: (page: number) => string;
  failed: (page: number) => string;
  /** The part that was prepared: "as 20 primeiras páginas de 52". */
  first: (count: number, total: number) => string;
}

export const PAGE_WORDS: DocumentPageWords = {
  region: "Páginas do documento",
  name: "Página",
  goTo: "Ir para página",
  previous: "Página anterior",
  next: "Próxima página",
  fit: "Ajustar à página",
  loading: (page) => `Carregando página ${page}…`,
  failed: (page) => `Não foi possível carregar a página ${page}.`,
  first: (count, total) =>
    count === 1 ? `a primeira página de ${total}` : `as ${count} primeiras páginas de ${total}`,
};

export const SLIDE_WORDS: DocumentPageWords = {
  region: "Slides da apresentação",
  name: "Slide",
  goTo: "Ir para slide",
  previous: "Slide anterior",
  next: "Próximo slide",
  fit: "Ajustar ao slide",
  loading: (page) => `Carregando slide ${page}…`,
  failed: (page) => `Não foi possível carregar o slide ${page}.`,
  first: (count, total) =>
    count === 1 ? `o primeiro slide de ${total}` : `os ${count} primeiros slides de ${total}`,
};

export const DocumentPageWordsContext = createContext(PAGE_WORDS);

export const useDocumentPageWords = () => useContext(DocumentPageWordsContext);
