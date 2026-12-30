# Preview Manifest Unificado (`schema_version: 1`)

Contrato tipado e versionado para o **Attachment Viewer** unificado (issue `#1197`, épico `#806`). Define a representação comum retornada pelo servidor para imagens, documentos multipágina, planilhas, texto e fallback seguro, **sem URLs públicas, URLs assinadas ou metadados internos de storage/criptografia**.

## Endpoint autenticado (`#1198`)

- **Rota pública:** `GET /api/files/attachments/{attachmentID}/preview-manifest`
- **Rota interna (`file-service`):** `GET /attachments/{attachmentID}/preview-manifest`
- **Autenticação e cabeçalhos:** exige `Authorization: Bearer <access-token>` e sessão ativa; responde sempre com `Content-Type: application/json`, `X-Content-Type-Options: nosniff` e `Cache-Control: private, no-store`.
- **Envelope de resposta (`200`):** `{"data": <PreviewManifest v1>}`.

| Status | Código                | Quando                                                                                                                                                                  |
| ------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | —                     | Sessão ativa, usuário autorizado no workspace/canal/DM, anexo `clean` e não removido. Se expirado, retorna `preview_status: "expired"` sem `pages`/`variants`/`sheets`. |
| `401`  | `unauthorized`        | Token ausente/inválido ou sessão expirada/revogada.                                                                                                                     |
| `403`  | `file_not_scanned`    | Anexo visível ao chamador, porém `status` diferente de `clean` (`pending_scan`, `rejected`, etc.).                                                                      |
| `404`  | `not_found`           | Anexo inexistente, removido, UUID inválido ou fora do alcance do usuário (não-enumerante; cobre BOLA/IDOR).                                                             |
| `503`  | `service_unavailable` | Uploads desabilitados ou dependências indisponíveis.                                                                                                                    |

O endpoint legado `GET /api/files/attachments/{attachmentID}/document-preview` (`documentPreviewManifest`) permanece inalterado durante a transição.

## Invariantes de segurança

1. **Sem URLs nem topologia:** o manifest nunca contém `url`, `signed_url`, `public_url`, chave do SeaweedFS, FID, KEK ou DEK. Toda leitura de bytes continua ocorrendo mediante `Authorization: Bearer` nos endpoints autenticados do `file-service` (`/preview`, `/document-preview/pages/{page}`, `/content`).
2. **Autorização e gate de scan:** nenhum manifest pode revelar conteúdo derivado antes da aprovação do malware scan (`status = clean`) e da autorização do usuário no destino.
3. **Fail-closed:** clientes devem descartar campos desconhecidos e rejeitar manifests com `schema_version` incompatível, valores de enum fora do conjunto fechado ou esquemas de URL em identificadores (`sheets[].id`).

## Campos do contrato (`v1`)

| Campo             | Tipo                     | Obrigatório          | Descrição                                                                                                        |
| ----------------- | ------------------------ | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `schema_version`  | `int` (`1`)              | Sim                  | Versão do contrato (`PreviewManifestSchemaVersion`). Evoluções futuras na `v1` são estritamente aditivas.        |
| `attachment_id`   | `string` (UUID)          | Sim                  | Identificador do anexo no `file-service`.                                                                        |
| `preview_status`  | `string`                 | Sim                  | Estado do ciclo de vida: `pending`, `scanning`, `generating`, `available`, `failed`, `blocked`, `expired`.       |
| `preview_kind`    | `string`                 | Sim                  | Seleciona o renderer no cliente: `image`, `document`, `spreadsheet`, `text`, `none`.                             |
| `mime_type`       | `string`                 | Sim                  | Tipo detectado no servidor (nunca o declarado sem validação).                                                    |
| `file_name`       | `string`                 | Sim                  | Nome normalizado apenas para exibição.                                                                           |
| `size`            | `int64` (`>= 0`)         | Sim                  | Tamanho do plaintext em bytes.                                                                                   |
| `page_count`      | `int`                    | Apenas `document`    | Total de páginas renderizadas/disponíveis (`>= 0`).                                                              |
| `pages`           | `PreviewManifestPage[]`  | Apenas `document`    | Lista estritamente crescente por `number` (`>= 1`) com dimensões opcionais (`width`, `height` positivos em par). |
| `width`, `height` | `int`                    | Apenas `image`       | Dimensões da mídia (`> 0` em par quando presentes).                                                              |
| `variants`        | `string[]`               | Apenas `image`       | Perfis servíveis autenticados: `thumbnail`, `timeline`, `viewer` (sem duplicatas).                               |
| `sheets`          | `PreviewManifestSheet[]` | Apenas `spreadsheet` | Lista de abas `{ id, name }` read-only (`id` sem esquema de URL e sem duplicatas).                               |

## Exemplos por `preview_kind`

### Documento (`document`)

```json
{
  "schema_version": 1,
  "attachment_id": "11111111-1111-4111-8111-111111111111",
  "preview_status": "available",
  "preview_kind": "document",
  "mime_type": "application/pdf",
  "file_name": "relatorio.pdf",
  "size": 4829130,
  "page_count": 2,
  "pages": [
    { "number": 1, "width": 1240, "height": 1754 },
    { "number": 2, "width": 1240, "height": 1754 }
  ]
}
```

### Imagem (`image`)

```json
{
  "schema_version": 1,
  "attachment_id": "11111111-1111-4111-8111-111111111111",
  "preview_status": "available",
  "preview_kind": "image",
  "mime_type": "image/png",
  "file_name": "diagrama.png",
  "size": 204800,
  "width": 1920,
  "height": 1080,
  "variants": ["thumbnail", "timeline", "viewer"]
}
```

### Planilha (`spreadsheet`)

```json
{
  "schema_version": 1,
  "attachment_id": "11111111-1111-4111-8111-111111111111",
  "preview_status": "available",
  "preview_kind": "spreadsheet",
  "mime_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "file_name": "balanco.xlsx",
  "size": 81920,
  "sheets": [
    { "id": "sheet-1", "name": "Janeiro" },
    { "id": "sheet-2", "name": "Resumo" }
  ]
}
```

### Texto (`text`) e Fallback (`none`)

```json
{
  "schema_version": 1,
  "attachment_id": "11111111-1111-4111-8111-111111111111",
  "preview_status": "blocked",
  "preview_kind": "none",
  "mime_type": "application/octet-stream",
  "file_name": "arquivo.dwg",
  "size": 12582912
}
```

## Implementações de referência

- Go (`file-service`): `services/file-service/internal/domain/preview_manifest.go`
- TypeScript (`apps/web`): `apps/web/src/chat/previewManifest.ts`

## Impacto e rollback

- A migration aditiva `migrations/files/000028_attachment_preview_page_dimensions.{up,down}.sql` (issue `#1206`) adiciona `preview_width`/`preview_height` (em `files.attachments`) e `width`/`height` (em `files.attachment_preview_pages`), todas `SMALLINT` anuláveis com constraint de par positivo.
- Compatibilidade blue/green: linhas legadas permanecem `NULL` e são omitidas na resposta; slots antigos ignoram as colunas novas.
- Ordem de rollback: reverter os slots de `file-service` e `web` antes de executar a migration `000028` `down`.
- A migration `000029_attachment_preview_text_layer` (issue `#1208`) amplia dois CHECKs de `files.attachment_preview_pages` para aceitar a camada de texto em `page_number = 0`. Slots antigos ignoram a linha e continuam apagando o objeto dela. O `down` põe esses objetos na fila de remoção antes de apagar as linhas; reverta os slots antes de executá-lo.
