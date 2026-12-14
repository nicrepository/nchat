# Issue #1134 — Formatação do composer

## Verificação local

Na raiz, com as dependências do workspace e os navegadores do Playwright instalados, execute os testes do editor e a matriz visual.

```sh
pnpm --filter @nchat/web test src/chat/ChatComposer src/chat/ComposerButton src/chat/ComposerToolbar src/chat/useChatEditor src/chat/tiptapSerializer src/chat/RichTextRenderer
pnpm --filter @nchat/web test:e2e --config playwright.composer.config.ts --workers=2 --retries=0
```

A configuração específica roda o mesmo cenário em Chromium, Firefox e WebKit.
A configuração padrão inclui o cenário em Chromium. A API isolada de
`installMessagingMocks` mantém as mensagens entre recargas. Em DM, grupo e
canal, conferir também o texto e o formato depois de gravar e editar em um
ambiente de teste com o serviço de chat.

Cada execução grava PNGs por cenário no diretório de resultados do Playwright.
Para comparar duas revisões, use o mesmo teste, navegador, fontes e sistema
operacional, com um `--output` diferente por revisão. Compare `rest`, `selected`
e `hover` no recorte da caixa. O tooltip fica em um portal e aparece na captura
da página inteira. As larguras são 1280, 390 e 640 pixels CSS. A última simula
a área útil de 1280×720 a 200%. A validação manual de zoom nativo e leitor de
tela continua necessária.

No caso do itálico, compare a última palavra com a versão vertical na mesma
página. O teste aguarda a face Inter Italic carregada e compara os pixels no
editor, na mensagem, na citação e na edição. Revise também as imagens de
listas, em particular os marcadores e a quebra antes de “continuação”.

## Texto armazenado e compatibilidade

O leitor de `body_text` é compartilhado pela timeline e pela edição. O formato
v1 continua com a gramática legada. Em v2 e v3, o texto digitado escapa a
própria barra invertida. A sequência de uma única barra seguida por `!1`
identifica a primeira versão das extensões de linha. Um prefixo digitado como
texto é escapado normalmente. O formato v3 mantém os tokens de menção.

| Prefixo | Posição e interpretação                                                                        |
| ------- | ---------------------------------------------------------------------------------------------- |
| `\!1p:` | Um nível abaixo do item, inicia outro parágrafo do mesmo item.                                 |
| `\!1b:` | Um nível abaixo do item, continua o parágrafo após uma quebra suave.                           |
| `\!1s:` | Antes da indentação, inicia outra lista adjacente do mesmo tipo.                               |
| `\!1e:` | Ocupa todo o texto de um item vazio e protege o marcador da remoção de espaços nas pontas.     |
| `\!1t:` | No início de uma linha de texto que, depois da formatação, se parece com um marcador de lista. |

O recuo continua sendo de dois espaços. O primeiro número de cada lista
ordenada define seu início. Fora de listas, parágrafos e quebras simples
continuam usando uma nova linha e reabrem como parágrafos. Blocos de código
mantêm o texto literal. O servidor remove espaços nas extremidades do corpo.

A criação por Tab e a colagem admitem até seis níveis. O leitor aceita listas
históricas mais profundas até o limite estrutural de 200 níveis imposto pelo
orçamento de 40.000 caracteres. A mesma política de tamanho é aplicada ao
texto serializado, incluindo marcas e escapes. A colagem limita também o
HTML a 524.288 unidades UTF-16 e a quantidade de itens a 13.334.

## Publicação e reversão

Os dois lados do codec estão nesta alteração. Para publicação escalonada,
distribua primeiro o leitor atualizado e valide a edição de mensagens antigas.
Libere depois o escritor das novas sequências. Clientes antigos e superfícies
que exibem o corpo bruto podem mostrar os prefixos em mensagens com as novas
estruturas. Ao reverter a escrita, mantenha o leitor atualizado enquanto
houver mensagens gravadas com esses prefixos. A implantação dispensa migração
de banco e reescrita do histórico.
