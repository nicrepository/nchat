# ADR-0007 — Auditoria do pipeline de preview, conversores e contratos existentes de anexos

## Status

Proposed — entrega da issue #1195 (auditoria `806-01` do épico #806). Este ADR
inventaria o pipeline existente, documenta lacunas, invariantes e componentes
reutilizáveis, e registra decisões pendentes (`D-1` a `D-8`) que pertencem às
subissues #1196–#1214. Nenhuma decisão de produto ou contrato futuro é tomada
aqui.

**Como ler.** Cada afirmação pertence a uma destas categorias:

- **Fato:** comportamento atual verificado no código, schema ou testes.
- **Invariante:** propriedade de segurança, autorização ou integridade que
  qualquer mudança do épico #806 precisa preservar.
- **Lacuna:** divergência entre o estado atual e o escopo do épico #806.
- **Reuso:** componente existente aproveitável diretamente ou por extensão.
- **Decisão pendente (`D-n`):** definição atribuída explicitamente às subissues
  #1196–#1214.

## 1. Contexto e fluxo atual ponta a ponta

O épico #806 exige um **Attachment Viewer** único para imagens, GIFs, PDFs,
documentos Office, planilhas, CSV, TXT/logs e fallback seguro, com rolagem
contínua multipágina, zoom/pan, busca textual em PDF, preservação de contexto e
reuso integral de autorização, malware scan e envelope encryption.

Fluxo atual (**Fato**):

```text
Upload (POST /api/files/{channels|dm}/{id}/attachments)
  ├─ BearerAuth -> AuthorizeDestination (canal/DM + max_upload_bytes)
  ├─ UploadAdmission (advisory locks global + por usuário, fail-closed)
  ├─ MaxBytesReader -> streaming + Envelope Encryption (NCF1, 64 KiB chunks) -> SeaweedFS
  ├─ filepolicy.Inspect (v1) + domain.InitialPolicyPreviewStatus -> pending_scan
  ▼
Scan Worker (ClamAV + revalidação policy v1 + scan_content_sha256 + receipt)
  ├─ status = clean (CHECK: format_scan_version >= format_policy_version)
  └─ Valkey broadcast: attachment.status (sem evento para preview pronto)
  ▼
Preview Worker (poll 10s, batch 1, lease 75s, timeout 45s, max 3 tentativas)
  ├─ ClaimDuePreviews (status = 'clean' AND deleted_at IS NULL)
  ├─ AttachmentFence (advisory lock) + RevalidateClaim -> verify & decrypt
  ├─ PreviewRenderer:
  │    ├─ PNG/JPEG/GIF -> stdlib image -> JPEG <= 1280px (40M px cap)
  │    ├─ PDF -> go-pdfium WASM/wazero -> até 20 págs JPEG <= 1280px
  │    ├─ DOCX/ODT/PPTX/PPT(.ppt legado) -> document-converter (LibreOffice) -> PDF -> PDFium
  │    └─ CSV/XLSX/ODS -> stdlib parser -> 1 JSON bounded (500 linhas x 50 cols)
  └─ Derived Storage: pág. 1 em files.attachments, págs. 2..N em attachment_preview_pages
                      SeaweedFS nchat/previews/<uuid>, DEK própria, TTL 30d
  ▼
Delivery (GET /preview, /document-preview, /document-preview/pages/{page}, /content)
  ├─ BearerAuth + authorizedAttachment + status = 'clean' (403 file_not_scanned)
  ├─ verifyOriginalSeal (streaming SHA-256 contra selo do original, 8 slots, fail-closed 503)
  └─ Cache-Control: private, no-store + X-Content-Type-Options: nosniff
  ▼
Frontend (apps/web/src/chat)
  ├─ AttachmentViewerHost (sobrevive à virtualização da timeline, restaura foco)
  ├─ AttachmentLightbox (imagens/GIF/WebP — sem zoom/pan/download/galeria)
  ├─ DocumentPreviewViewer (PDF/Office/Sheet — paginação discreta, sem continuous scroll)
  └─ usePreviewReconciliation (polling com backoff; sem evento realtime de preview)
```

## 2. Inventário de endpoints e contratos públicos

### 2.1 Rotas de `file-service`

Prefixo público `/api/files` removido pelo Traefik (`strip-files-prefix`).
Todas as rotas exigem `Authorization: Bearer <access-token>` e sessão ativa
(`services/file-service/internal/http/routes.go`, `router.go`). Quando
`FILE_UPLOADS_ENABLED=false` ou dependências estão indisponíveis, respondem
`503 service_unavailable` (`Unavailable`, nunca `404`).

| Método   | Rota (`routes.go`)                                          | Rate limit                            | Contrato atual                                                                                                                                                                                                      |
| -------- | ----------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/channels/{channelID}/attachments`                         | 20/min/user (`app.go:30`) + Admission | Upload multipart (`file`, `purpose`, `duration_ms`); passa pelo `upload-guard` (`536879104` bytes); retorna `201` com `AttachmentView`.                                                                             |
| `POST`   | `/dm/{conversationID}/attachments`                          | 20/min/user + Admission               | Idêntico ao de canal, escopado para DM/grupo (`dm`).                                                                                                                                                                |
| `GET`    | `/channels/{channelID}/attachments`                         | —                                     | Lista paginada (`limit` default 20/max 50, cursor `before`); retorna `attachments` + `next_cursor`; apenas metadados.                                                                                               |
| `GET`    | `/dm/{conversationID}/attachments`                          | —                                     | Idêntico ao de canal para DM/grupo.                                                                                                                                                                                 |
| `GET`    | `/attachments/{attachmentID}`                               | —                                     | Retorna `AttachmentView` (`id`, `filename`, `contentType`, `size`, `status`, `previewStatus`, `previewPageCount`, etc.). `PreviewContentType` tem tag `json:"-"`.                                                   |
| `DELETE` | `/attachments/{attachmentID}`                               | 20/min/user                           | Cancela draft não publicado (`CancelDraft`); retorna `204`.                                                                                                                                                         |
| `GET`    | `/attachments/{attachmentID}/content`                       | —                                     | Original exato (`Content-Disposition: attachment` RFC 5987, `Accept-Ranges: bytes`, `Cache-Control: private, no-store, no-transform`). Recusa multi-range com `416 range_not_supported`.                            |
| `GET`    | `/attachments/{attachmentID}/audio.mp3`                     | 20/min/user                           | Derivado MP3 explícito via `document-converter` (`/v1/convert-audio`); retorna `502 audio_transcode_failed` em falha de conversão.                                                                                  |
| `GET`    | `/attachments/{attachmentID}/preview`                       | —                                     | Preview pág. 1 (`Content-Disposition: inline` sem filename, `Accept-Ranges: none`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`). Renova TTL se restarem < 15 dias (`RenewPreviewExpiry`). |
| `GET`    | `/attachments/{attachmentID}/document-preview`              | —                                     | Manifest atual (`documentPreviewManifest`): `{attachmentId, kind, pageCount, labels}`. Exige `clean` (`403`) e `previewStatus=ready` (`409`).                                                                       |
| `GET`    | `/attachments/{attachmentID}/document-preview/pages/{page}` | —                                     | Página `1` delega para `GetPreview`; páginas `2..pageCount` lêem `attachment_preview_pages`; `page < 1`, não inteiro ou `> pageCount` retornam `404 not_found`.                                                     |
| `POST`   | `/attachments/{attachmentID}/document-preview/regenerate`   | 20/min/user                           | Reagenda preview `failed`/`expired` para `pending` (`204`); cooldown de 24h para `failed` (`409 preview_unavailable`).                                                                                              |

**Invariantes HTTP (**Fato**):**

- **Não-enumeração:** anexo inexistente, removido ou fora do alcance do usuário
  respondem `404 not_found` com corpo constante (`attachmentErrorMessage`,
  `attachment_handler.go:1054`).
- **Distinção de gates:** `401 unauthorized` (sessão/token inválido),
  `403 file_not_scanned` (visível, porém `status != clean`),
  `409 preview_not_available` (visível e `clean`, porém `previewStatus != ready`).
- **Isolamento de origem:** `/preview` e `/document-preview/pages/{page}` nunca
  ecoam `filename` nem servem bytes enviados pelo usuário (`attachment_handler.go:721-725,850-856`).

### 2.2 Rotas internas de `document-converter`

| Método | Rota (`handler.go`)   | Limites e contrato                                                                                                                                                                                                                                               |
| ------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/convert`         | Cabeçalho `X-Document-Format` (`docx`, `odt`, `ppt`, `pptx` e, desde a #1209, `rtf`). Lê no máximo `MaxInputBytes = 20 MiB`; devolve PDF (`%PDF-`) até `MaxOutputBytes = 50 MiB`. Rejeita conteúdo ativo/inválido antes de executar LibreOffice (`422 blocked`). |
| `POST` | `/v1/convert-audio`   | Cabeçalho `X-Audio-Format` (`ogg`, `wav`, `webm`, `mp4`); 1 conversão simultânea (`maxConcurrentAudioConversions`); valida magic bytes antes e frame MP3 na saída.                                                                                               |
| `GET`  | `/healthz`, `/readyz` | Probes sem conteúdo (`204`).                                                                                                                                                                                                                                     |

## 3. Inventário de MIME, Política v1 e Elegibilidade de Preview

A fonte de verdade de admissão e classificação é `services/file-service/internal/filepolicy/catalog.go`
(`Version = 1`). A elegibilidade de preview na política v1 é determinada por
`Format.Preview` via `filepolicy.PolicyPreviewMIME` e
`domain.InitialPolicyPreviewStatus` (`domain/preview.go:257-263`). Anexos legados
(`version == 0`) ainda passam por `filepolicy.PreviewMIME` + `previewableMIMEs`.

| Família / Formato     | `FormatID` / Status no catálogo v1                   | `MIME` canônico                                                      | `Preview` (v1)  | Renderer backend atual                                                    | Comportamento Web atual                                                  | Lacuna para #806                                                                                       |
| --------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| PNG / JPEG            | `png`, `jpeg` (`Allow`)                              | `image/png`, `image/jpeg`                                            | `true`          | Raster JPEG (`<= 1280px`)                                                 | Card usa `/preview`; Lightbox faz upgrade via `/content`                 | Falta viewer único com zoom/pan/reset/download/galeria (#1199, #1202–#1204)                            |
| GIF                   | `gif` (`Allow`)                                      | `image/gif`                                                          | `true`          | 1º frame JPEG (`<= 1280px`)                                               | Card busca `/content` (`<= 15 MiB`) respeitando `prefers-reduced-motion` | Integrar no viewer único mantendo controle de animação                                                 |
| WEBP                  | `webp` (`Allow`)                                     | `image/webp`                                                         | `false`         | Nenhum (stdlib sem WebP)                                                  | Card mostra ícone; Lightbox busca `/content` (`<= 15 MiB` no card)       | Sem thumbnail derivado no backend; avaliar decoder ou fallback no manifest                             |
| PDF                   | `pdf` (`Allow`)                                      | `application/pdf`                                                    | `true`          | PDFium WASM -> até 20 págs JPEG                                           | `DocumentPreviewViewer` página a página                                  | Sem rolagem contínua, sem virtualização, teto 20 págs, sem text layer/busca (#1205–#1208)              |
| DOCX / ODT            | `docx`, `odt` (`Allow`, `Office`)                    | OOXML Word / ODF Text                                                | `true`          | `document-converter` -> PDF -> PDFium                                     | `DocumentPreviewViewer` página a página                                  | Mesmo gap do PDF (paginação discreta, limite 20 págs); `document-converter` já isola bem (#1209)       |
| PPTX                  | `pptx` (`Allow`, `Office`)                           | OOXML Presentation                                                   | `true`          | `document-converter` -> PDF -> PDFium                                     | `DocumentPreviewViewer` página a página                                  | Falta integração no renderer contínuo com rail/slides (#1210)                                          |
| PPT (legado)          | `restricted` em `.ppt` (`catalog.go:164`)            | `application/octet-stream` (v0)                                      | `false` (v1)    | Suportado apenas em legado v0 (`InitialDocumentPreviewStatus`)            | Apenas legado via extensão `.ppt`                                        | Política v1 bloqueia `.ppt` (CFBF); fora de v1 salvo decisão explícita                                 |
| RTF                   | `restricted` (`catalog.go:165`)                      | —                                                                    | N/A (bloqueado) | Nenhum (`document-converter` só aceita `docx/odt/ppt/pptx`)               | Bloqueado no upload                                                      | **Lacuna crítica (#806 / #1209):** RTF não tem inspector v1, não é admitido no upload nem no conversor |
| ODP                   | `odp` (`Allow`, `Office`)                            | `application/vnd.oasis.opendocument.presentation`                    | `false`         | Nenhum (`document-converter` recusa `odp`)                                | `attachmentDocumentRules` lista sem renderer                             | Sem suporte de conversão/renderização                                                                  |
| XLSX / ODS            | `xlsx`, `ods` (`Allow`, `Office`)                    | OOXML Sheet / ODF Sheet                                              | `true`          | Stdlib zip+xml -> 1 JSON `sheetPreview`                                   | Tabela HTML com zoom via CSS (`style={{ zoom }}`)                        | Renderiza **apenas a 1ª aba**, teto 500 linhas x 50 cols, sem seletor de abas (#1211)                  |
| CSV                   | `csv` (`Allow`, `Data`)                              | `text/csv`                                                           | `true`          | Stdlib `encoding/csv` -> 1 JSON `sheetPreview`                            | Tabela HTML em `DocumentPreviewViewer`                                   | Coberto para 1ª grade; integrar shell único e UI tabular read-only (#1211)                             |
| TSV                   | `tsv` (`Allow`, `Data`)                              | `text/tab-separated-values`                                          | `false`         | Nenhum em v1 (`PolicyPreviewMIME` retorna `""`)                           | Listado em `documentMIMEsWithoutRenderer`                                | Sem renderer tabular v1 apesar de `renderCSV` suportar `\t`                                            |
| TXT / MD / JSON / XML | `txt` (`Allow`), `md`/`json`/`xml` (`Allow`, `Data`) | `text/plain`, `text/markdown`, `application/json`, `application/xml` | `false`         | Nenhum em v1 (`TXT` v0 passava por `renderCSV`)                           | Sem visualizador de texto seguro                                         | **Lacuna (#1212):** TXT e logs precisam de leitura segura via endpoint/preview sem risco de XSS        |
| ZIP / EML / Media     | `zip`, `eml`, `mp3/ogg/wav/mp4/webm/mov/avi`         | Respectivos                                                          | `false`         | Nenhum preview derivado (`audio`/`video` usam `/content` ou `/audio.mp3`) | Áudio/vídeo inline; demais apenas download                               | Fora de renderização de documento (fallback seguro + download no shell)                                |
| Bloqueados            | `.exe`, `.svg`, `.html`, `.docm`, etc.               | —                                                                    | N/A             | Bloqueado no upload (`415 file_policy_blocked`)                           | Nunca admitidos                                                          | **Invariante:** manter bloqueio absoluto                                                               |

## 4. Inventário de Conversores e Renderers

### 4.1 `services/file-service/internal/preview` (**Fato**)

- **Limites globais (`domain/preview.go:136-178`):** `MaxPreviewSourceBytes = 20 MiB`,
  `MaxPreviewSourcePixels = 40_000_000`, `MaxPreviewDimension = 1280`,
  `PreviewJPEGQuality = 80`, `MaxPreviewPDFPages = 20`,
  `MaxPreviewSheetRows = 500`, `MaxPreviewSheetColumns = 50`,
  `MaxPreviewCellBytes = 2048`.
- **Imagens (`image.go`):** usa `image/jpeg`, `image/png`, `image/gif`; checa
  dimensões por `image.DecodeConfig` antes de alocar pixels; re-encoda em JPEG
  removendo EXIF/metadados e achatando transparência em branco.
- **PDF (`pdf.go`):** `go-pdfium` em WebAssembly sob `wazero` (modo
  interpretador, `CGO_ENABLED=0`), memória linear limitada a `2048` páginas
  WASM (`128 MiB`), `FSConfig` vazio (sem acesso ao filesystem do host),
  `Stdout`/`Stderr` descartados (`io.Discard`), módulo fechado por contexto.
- **Containers Office (`document.go`, `xlsx.go`, `ods.go`):** inspeção via
  `documentguard.ArchiveXML` contra zip bombs, path traversal e conteúdo ativo
  (VBA/macros, ActiveX, embeddings, links externos). `xlsx.go` e `ods.go` usam
  `archive/zip` + `encoding/xml` da stdlib (não usam `excelize`) e leem apenas
  valores cacheados da primeira aba sem avaliar fórmulas.
- **Orçamento do worker (`preview_service.go:38-67`, `worker/preview_worker.go:26`):**
  `previewPollInterval = 10s`, `previewBatchSize = 1`, `previewMaxRenderAttempts = 3`,
  `previewJobTimeout = 45s`, `previewLease = 75s`, com `recover()` em
  `PreviewService.render` para conter panics de parsers.

### 4.2 `services/document-converter` (**Fato**)

- Executa LibreOffice headless (`runner.go:94-98`) em processo isolado por
  request sob `os.Root` (`runner.go:61`), `Setpgid: true` com `SIGKILL` no grupo
  em timeout (`runner.go:100-106`), nunca registra saída do LibreOffice em logs
  (`runner.go:115`).
- Valida estruturalmente OOXML/ODF via `documentguard.ArchiveXML` e PPT legado
  via `mscfb` (`handler.go:241-303`) antes de invocar o binário.

## 5. Inventário de Derived Storage e Ciclo de Vida

- **Persistência (`migrations/files/000003`, `000016`, `000017`, `000018`, `000019`):**
  - **Página 1** permanece nas colunas `preview_*` de `files.attachments`
    (evita `JOIN` no caso comum de imagem/PDF 1 pág.).
  - **Páginas 2..N** ficam em `files.attachment_preview_pages` (sem coluna de
    status; escritas atomicamente com a publicação da página 1 em
    `MarkPreviewReady`).
  - `preview_content_type` / `content_type` restrito por `CHECK` a
    `image/jpeg` e `application/vnd.nchat.preview-sheet+json`.
  - Trigger `attachments_preview_lifecycle_sync` sincroniza `preview_status`
    (`pending|ready|unsupported|failed`) e `preview_lifecycle_status`
    (`pending|scanning|generating|available|failed|blocked|expired`).
  - TTL de `available`: `30 days` (`000018`). `Preview()` chama
    `RenewPreviewExpiry` (deslizamento se faltar < 15 dias).
- **Criptografia e limpeza (`preview_service.go:563-738`):** cada página
  recebe `preview_object_id` UUID aleatório, chave em `nchat/previews/<uuid>`,
  DEK própria e `crypto.Binding` próprio. Falhas de remoção entram em
  `object_cleanup_jobs` (SR-002).
- **Lacuna observada:** `AttachmentService.DocumentPreviewPage` (`attachment_service.go:1284-1321`)
  não chama `renewPreviewExpiry`, apenas `Preview()` (`attachment_service.go:1261`)
  chama — navegar apenas páginas 2..N não renova o TTL do preview.

## 6. Inventário de Scan Gates, Integridade e Realtime

- **Upload (`attachment_handler.go:211-345`):** autentica, autoriza destino,
  adquire admission lock antes de tocar `r.Body`, cifra em streaming e só
  finaliza como `pending_scan` após inspeção `filepolicy`.
- **Scan gate no banco (`000019`):** `attachments_format_version_check` proíbe
  `status = 'clean'` enquanto `format_scan_version < format_policy_version`.
- **Scan gate no worker (`preview_store.go:80-104,164-173,256-294`):**
  `ClaimDuePreviews`, `RevalidateClaim` (dentro de `AttachmentFence` via
  advisory lock) e `MarkPreviewReady` (com fencing token `preview_attempts`)
  exigem `status = 'clean'` e `deleted_at IS NULL`.
- **Scan gate e integridade na entrega (`attachment_service.go:1239-1358`, `verified_object.go:64-88`):**
  toda leitura (`/content`, `/preview`, `/document-preview`, `/pages/{page}`,
  `/audio.mp3`) passa por `downloadableAttachment` (`status == clean`). Antes de
  servir qualquer preview derivado, `verifyPreviewOriginal` valida o SHA-256
  do original contra o selo do scan em streaming (sem spool em disco, limitado a
  `8` slots concorrentes por processo, fail-closed `503`).
- **Realtime (`services/file-service/internal/events/attachment_status.go`):**
  publica somente `attachment.status` (`schema_version = 1`) no Valkey quando o
  scan termina. **Lacuna (#1213):** não há evento `preview.ready`; o web usa
  polling com backoff em `usePreviewReconciliation.ts`.

## 7. Auditoria da Camada Web / UI Atual

- **Reuso (`AttachmentViewerHost.tsx`):** hospeda os viewers acima da timeline
  virtualizada, evitando perda do modal quando a linha da mensagem é desmontada,
  e restaura foco ao elemento disparador (ou `onFocusFallback`).
- **Reuso (`previewScheduler.ts`, `lazyAttachment.ts`, `useAttachmentBlobUrl.ts`):**
  agendamento, gate por visibilidade/proximidade e ciclo de `ObjectURL` já
  estão isolados e testados.
- **Lacunas de UI/UX (#1199–#1214):**
  1. Dois shells separados (`AttachmentLightbox.tsx` e `DocumentPreviewViewer.tsx`)
     com estilos e cabeçalhos distintos.
  2. `AttachmentLightbox.tsx` não possui zoom/pan/reset, botão de download, nem
     navegação entre imagens da mesma mensagem.
  3. `DocumentPreviewViewer.tsx` renderiza uma página por vez (`chevron_left` /
     `chevron_right`), sem rolagem vertical contínua, sem virtualização por
     dimensões estáveis, sem rail de miniaturas e sem text layer/busca em PDF.
  4. Planilhas usam `style={{ zoom }}` (propriedade CSS não padronizada para
     layout responsivo) e exibem apenas a primeira aba sem nome da aba.
  5. Ausência de visualização inline segura para TXT/logs.

## 8. Matriz de Reuso e Lacunas por Subissue (#1196–#1214)

| Subissue                                 | O que reutilizar diretamente                                                         | Lacuna principal a resolver                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `#1196` Taxonomia de capacidade          | `filepolicy/catalog.go`, `attachmentDocumentRules.ts`, `attachmentImageRules.ts`     | Unificar capacidade de preview entre backend e frontend (incluindo `webp`, `txt`, `rtf`, `tsv`) |
| `#1197` / `#1198` Preview Manifest       | `GetDocumentPreviewManifest`, `AttachmentView`                                       | Evoluir contrato de `/document-preview` mantendo compatibilidade (ver `D-1`, `D-2`)             |
| `#1199` / `#1200` Shell & Header         | `AttachmentViewerHost.tsx`, foco/portal/a11y base                                    | Substituir `AttachmentLightbox` + `DocumentPreviewViewer` por shell único com header contextual |
| `#1201`–`#1204` Imagens                  | `AttachmentImagePreview.tsx`, `useAttachmentBlobUrl.ts`, regra de GIF/reduced motion | Fit-to-screen sem crop inicial, zoom/pan/reset e navegação entre imagens da mensagem            |
| `#1205`–`#1208` PDF                      | `pdf.go` (WASM), `attachment_preview_pages`, `previewScheduler.ts`                   | Rolagem contínua, virtualização com dimensões prévias (`D-3`), rail, text layer/busca (`D-4`)   |
| `#1209` / `#1210` Office & PPTX          | `services/document-converter` (`/v1/convert`), `documentguard.ArchiveXML`            | Suporte seguro a RTF (`D-5`) e integração contínua de slides PPTX                               |
| `#1211` XLSX / CSV                       | `renderXLSX`, `renderODS`, `renderCSV`, `PreviewContentTypeSheet`                    | UI read-only polida, multi-aba quando aplicável (`D-6`), remover `style={{ zoom }}`             |
| `#1212` TXT e logs                       | Inspeção `filepolicy` (`Text`, UTF-8)                                                | Endpoint/forma derivada segura para leitura paginada/limitada de TXT/logs (`D-7`)               |
| `#1213` Navegação/drafts/`preview.ready` | `events/attachment_status.go` (Valkey), `usePreviewReconciliation.ts`                | Publicar evento `preview.ready` e preservar scroll/draft ao abrir/fechar viewer                 |
| `#1214` QA final                         | Suíte `attachment_scan_gate_test.go` e Playwright chat                               | Cobertura E2E mobile/desktop, teclado, autorização e retenção                                   |

## 9. Decisões Pendentes (`D-1`..`D-8`)

- **D-1 (#1197/#1198) — Evolução do Manifest:** evoluir `documentPreviewManifest`
  adicionando campos aditivos (`capabilities`, `dimensions`, `sheets`, etc.) sem
  quebrar `attachmentId`, `kind`, `pageCount` e `labels` atuais.
- **D-2 (#1197/#1198) — Autorização de manifest antes de `ready`:** hoje
  `GetDocumentPreviewManifest` retorna `409 preview_not_available` quando
  `previewStatus != ready`; decidir se o manifest unificado deve responder estado
  (`pending`/`failed`/`unsupported`) para anexos `clean` ou manter `409`.
- **D-3 (#1205/#1206) — Dimensões e teto de páginas PDF:** `MaxPreviewPDFPages`
  atual é `20` e as páginas não armazenam `width`/`height` no banco; decidir
  entre persistir dimensões por página na renderização ou servir PDF/text-layer
  com virtualização incremental.
- **D-4 (#1208) — Text layer e busca em PDF:** escolher entre extração de texto
  bounded no `file-service` (via PDFium WASM) vs renderização client-side com
  PDF.js sobre `/content` (avaliando risco de memória em dispositivos móveis e
  isolamento de conteúdo não confiável). **Decidido (#1208):** extração no
  `file-service`, pelo PDFium isolado que já desenha as páginas. O original não
  chega ao navegador, o celular não carrega um segundo leitor de PDF e DOCX, ODT e
  PPTX ganham busca pelo mesmo caminho. Contrato em `docs/api/file-attachments.md`.
- **D-5 (#1209) — Suporte a RTF:** remover `.rtf` de `restricted` no
  `filepolicy` apenas após definir inspector dedicado de estrutura e suporte no
  `document-converter`, mantendo bloqueio de conteúdo ativo/OLE. **Decidido (#1209):**
  `documentguard.InspectRTF` lê todas as palavras de controle numa passada e a
  admissão, o worker de scan e o conversor aplicam a mesma regra. A versão da
  política não muda: um serviço antigo não conhece o formato e o recusa, enquanto
  subir a versão pararia todos os uploads até o worker de scan ser atualizado.
- **PPTX (#1210) — Slides:** o renderer é o mesmo dos documentos paginados, sem
  modo de apresentação. A leitura abre com o slide inteiro na área visível e chama
  as páginas de slides; o tipo do anexo decide, não o manifest. Slide oculto e
  anotação do orador não saem do conversor, e o teste de integração garante isso.
  Quando o arquivo tem mais páginas do que o teto de 20, a leitura termina com o
  aviso de quantas foram mostradas, em qualquer documento paginado.
- **D-6 (#1211) — Multi-aba em planilhas:** definir se `PreviewContentTypeSheet`
  passa a suportar seleção de abas via `attachment_preview_pages` (1 página por
  aba) ou metadados no manifest. **Decidido (#1211):** uma página por aba, sem
  migration. Cada aba já nasce cifrada, com chave própria, atrás dos mesmos
  controles e apagada pelas mesmas rotinas. O nome das abas é conteúdo do
  documento: vai na primeira página, nunca no manifest. Aba oculta não é gerada.
  Os valores são os guardados no arquivo, no formato que o autor vê, e fórmula não
  é avaliada. O tamanho em bytes por aba e por arquivo limita o resultado, porque
  linhas, colunas e células multiplicadas chegariam a centenas de MB. Contrato em
  `docs/api/file-attachments.md`.
- **D-7 (#1212) — TXT/logs em v1:** definir se o viewer consome texto sanitizado
  derivado (ex.: `PreviewContentTypeText` ou JSON bounded) ou `/content` com
  `Blob` limitado no cliente sob `nosniff`. **Decidido (#1212):** o original, por
  `/content` com `Range` dos primeiros 2 MiB, e sem `Blob`: os bytes viram texto na
  memória e entram na página só como nós de texto. Um derivado teria os mesmos bytes e
  a mesma autorização, ao custo de worker, cifragem e retenção de mais uma cópia, e
  não abriria o que já foi enviado. A segurança vem de nunca interpretar o conteúdo,
  e não de sanitizá-lo. Contrato em `docs/api/file-attachments.md`.
- **D-8 (#1213) — Evento `preview.ready`:** definir payload no barramento Valkey
  (`events/attachment_status.go`) e contrato no `chat-service` WebSocket sem
  vazar metadados internos além do já visível no canal/DM.

## 10. Impacto, Compatibilidade e Rollback

- **Impacto:** esta tarefa adiciona apenas documentação (`ADR-0007`) e testes de
  contrato caracterizando o pipeline atual; nenhuma rota, schema de banco,
  política de admissão ou componente de UI foi alterado.
- **Compatibilidade e rollback:** impacto zero em runtime e em deploys N/N+1;
  rollback imediato por reversão do commit/PR.
