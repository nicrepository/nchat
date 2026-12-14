# Atualização de release do nchat em produção (#1244)

Este plano trata só da **atualização de release**: levar a produção da release
2026.10.14 até a base que carrega o #1244. A **ativação do Guardian** (chaves,
gerações, `enable_scan_receipts`, logins dedicados em produção) é outra operação,
com runbook próprio (`clamav-guardian-rollout-1244.md`), e só começa depois que
esta terminar e passar a janela de observação.

Nada aqui foi executado em ambiente real. Os números vêm de ensaio em PostgreSQL
descartável, com esquema e dados sintéticos; nenhum dump de produção foi usado.

## 1. As três árvores

| Ref                                 | O que é                                         | auth | chat                  | files                          | Total |
| ----------------------------------- | ----------------------------------------------- | ---- | --------------------- | ------------------------------ | ----- |
| `7280865` (main)                    | Release 2026.10.14, **em produção**             | 13   | 71 (até 000069)       | 18 (até 000018)                | 102   |
| `release/2026.11.04` (branch local) | Reconciliação de main com develop até `57d8a16` | 13   | 73 (+000070, +000071) | 19 (+000019)                   | 105   |
| `49081d6` (HEAD do #1244)           | develop                                         | 13   | 73                    | 22 (+000020, +000021, +000022) | 108   |
| worktree do #1244 (não commitado)   | HEAD + arquivos novos                           | 13   | 73                    | 25 (+000023, +000024, +000025) | 111   |

Leituras feitas só com git (`ls-tree`, `diff`, `merge-base`):

- `7280865` é o merge-base de `release/2026.11.04` com ela mesma: a branch de
  release **contém** a produção. A ponta de develop que ela reconcilia (`57d8a16`)
  é ancestral do HEAD. Já `7280865` e o HEAD só compartilham o commit raiz
  (as releases entram em main por squash), por isso contar commits não serve.
- **Nenhuma migration comum mudou de conteúdo** entre as três árvores (blobs
  idênticos). Isso importa porque `migrate.sh` recusa continuar quando o SHA-256
  de uma migration aplicada muda.
- `000025_signature_generation_registrar` é da frente REGISTRAR e ainda está em
  desenvolvimento. Os runners abaixo a incluem automaticamente.

### Migrations por etapa

| Etapa                      | Migrations                                                                                                   | Natureza (gates do repositório)                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: 2026.10.14 → 2026.11.04 | `chat/000070_meetings`, `chat/000071_meeting_creation_idempotency`, `files/000019_attachment_format_policy`  | Expand-only. `rollback-schema-gate.sh 7280865 release/2026.11.04`: PASS                                                                                                                                                           |
| B: 2026.11.04 → HEAD       | `files/000020_signature_freshness`, `000021_scan_queue_fencing`, `000022_scan_global_capacity`               | Expand-only, políticas **dormentes** (`enabled=false`). `rollback-schema-gate.sh 7280865 HEAD`: PASS. `000022` trava `files.attachments` em SHARE ROW EXCLUSIVE durante a transação                                               |
| C: HEAD → #1244            | `files/000023_scan_receipt_authority`, `000024_clamav_engine_1_4_7`, `000025_signature_generation_registrar` | `000023` se declara **contract-phase** (rename atômico de `persist_scan_v2`). O gate de rollback não aceita esse marcador: voltar a aplicação para antes de C exige atestado em `rollback-schema-attestations.txt` ou é bloqueado |

O delta “files +6, chat +2” do relatório de infraestrutura é a soma de A, B e C
sem a 000025.

### Contrato de configuração e manifests

- **Migrator:** `Dockerfile.migrations`, `migrate.sh` e `run-migrations.sh` são
  iguais nas três árvores. A imagem é `postgres:16.10-alpine`: o cliente `psql` 16.10
  fala com o servidor 18.6 da produção (ensaiado, funciona).
- **Hook de grants** (`scripts/db/grant-runtime.sql`): igual entre 2026.10.14 e
  2026.11.04; +44 linhas no HEAD (column grants em `files.attachments`, políticas
  só-leitura); +12 no worktree (`apply_scan_receipt_grants()`).
- **Variáveis novas do file-service:**
  - A: `APP_ENV` (sem default, falha fechado), `FILE_MALWARE_SCAN_REQUIRED`,
    `FILE_ENTERPRISE_{ARCHIVES,DATA,OFFICE}_ENABLED`;
  - B: `FILE_BOOT_MODE` (default `combined`), `FILE_DB_MAX_CONNECTIONS`,
    `FILE_MALWARE_SCAN_CONCURRENCY` (1–4), `FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS`
    (sem default: sem ela o worker fica fechado), `DOCUMENT_CONVERTER_URL` e
    `DOCUMENT_CONVERTER_TIMEOUT_SECONDS`;
  - C: `CLAMAV_GUARDIAN_*`, `CLAMAV_RECEIPT_*`, `FILE_MALWARE_GUARDIAN_*`,
    `FILE_MALWARE_RECEIPT_VERIFIER_*`, `FILE_MALWARE_SCAN_RECEIPTS_REQUIRED`,
    `SEAWEEDFS_FILER_{AUTH_DIR,TLS_SERVER_NAME}`.
  - Não verificado aqui: se o overlay de `k3s-producao` já define `APP_ENV` e
    `FILE_MALWARE_SCAN_REQUIRED`. Conferir antes da etapa A.
- **Manifests no repositório nchat:** de A só muda o RBAC do deployer
  (`deployments/scale` para o drain Blue/Green, #1108). De B, o nodeSelector do
  Job de migrations do dev (`vm-dev-01`) e os candidatos ClamAV, que ficam fora
  do overlay de produção.

## 2. Achados que mudam o plano

1. **`migrate.sh` registra como aplicada uma migration que falhou e sai com 0.**
   `with_migration_lock` faz `set +e` antes de chamar o comando. Um erro de SQL
   numa migration (que roda em `BEGIN…COMMIT` e é desfeita) segue para
   `record_apply_clean`. O Job termina “Complete” e o release continua com o
   esquema faltando. No `down` acontece o mesmo: a linha some de
   `schema_migrations` e o esquema fica.
   - Prova: `/tmp/nchat-1244-op2.ohOTseOx/pg18/migrate-errexit-probe.log`
     (migration com `SELECT 1/0` → “Applied 2 migration(s)”, exit 0, `dirty=f`,
     tabela inexistente).
   - Vale para a release em produção, porque o runner não mudou desde `7280865`.
   - **Bloqueia o upgrade até corrigir.** O arquivo não é desta frente. Correção
     sugerida: rodar o comando dentro de `( set -e; "$@" )` em
     `with_migration_lock`, mais um teste que reproduza a sonda.
   - Até lá, todo log do Job tem de ser lido procurando `ERROR:`. O
     `postgres-release-matrix.sh` já falha nesse caso.
2. **Rodar o Job de migrations de uma release antiga depois de C reabre a
   autoridade de recibos.** O hook de 2026.10.14 e 2026.11.04 reaplica
   `GRANT … ON ALL TABLES IN SCHEMA files TO nchat_app`, o que devolve escrita em
   `scan_receipt_keys` e afins. No ensaio, `scan-receipt-authority.sql` falhou com
   “runtime identity reaches private receipt authority”. Reaplicar o hook do
   worktree fechou de novo.
   - **Regra:** depois de C, nunca rodar a imagem de migrations de uma release
     anterior, nem em rollback. Rollback de aplicação é só troca de selector.
3. **Os logins dedicados podem nascer depois da 000023.** É a ordem da produção,
   onde hoje só existem `nchat_app` e `nchat_migrator`. Reaplicar o hook
   (`run-migrations.sh up`) concede tudo o que é preciso.
   - Antes da ativação, `verify-file-receipt-runtime.sql` recusa ingest e preview.
     Isso é esperado, porque o papel compartilhado ainda tem o caminho legado de
     aprovação. Depois da ativação sintética os quatro logins passam.
4. **Down depois de uma ativação:** a 000025 desce sozinha, de propósito. A 000024
   recusa (“disable the signature policy…”) e a 000023 também (“activated scan
   receipt authority cannot be removed”). Por causa do achado 1, o `migrate.sh`
   apaga essas linhas de `schema_migrations` mesmo assim. Depois disso, um `up`
   tenta reaplicar a 000023 sobre objetos que existem. Antes da correção do item 1,
   **não usar `down` com políticas ativas**.
5. **Restos depois do down até 2026.10.14:** o esquema volta igual ao da
   2026.10.14, menos 42 column grants em `files.attachments` deixados pelo hook do
   HEAD. Eles são um subconjunto do grant de tabela que o hook antigo devolve, ou
   seja, não ampliam acesso. Os dados sintéticos se preservaram em todo o ciclo.
6. **Release antiga sobre esquema novo (Blue/Green):** antes de qualquer ativação,
   as instruções SQL de upload, aprovação e rejeição de `attachment_store.go` da
   2026.10.14 funcionam como `nchat_app` sobre o esquema do worktree. Depois da
   ativação, a aprovação antiga é recusada (“fresh scan evidence required”). Isso
   é intencional: um rollback de aplicação após a ativação deixa uploads em
   quarentena, sem abrir nada.
7. **File-service do HEAD com políticas dormentes:** pelo comentário da 000020 e
   pelo `scan-queue-fencing-1129.md` (passo 4), o worker novo não aprova sem
   política de assinaturas ativa e sem `FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS`.
   Se todos os workers antigos forem trocados antes de ativar, a fila de scans
   fica em quarentena. Isso não foi medido no nível da aplicação neste ensaio.
   A etapa B precisa de janela e decisão explícitas.

## 3. Pré-requisitos

- [ ] Achado 1 corrigido em `scripts/db/migrate.sh`, com teste. Esta é a condição
      para usar o Job como gate.
- [ ] Backup lógico do banco `nchat` feito e **restaurado** num PG 18.6
      descartável antes de cada etapa. Hoje a existência do dump diário do `nchat`
      não foi confirmada.
- [ ] Imagem de migrations de cada etapa construída e com digest registrado. O
      cliente é 16.10 (alpine), e o ensaio cobre 16.10 → 18.6.
- [ ] Overlay de produção com as variáveis da etapa conferidas (seção 1).
- [ ] `rollback-schema-gate.sh <alvo> <candidato>` com PASS, e, para C,
      atestado revisado da 000023 ou aceite explícito de que não há rollback de
      aplicação através de C.
- [ ] Matriz verde no commit candidato:
      `NCHAT_PG_VERSIONS="16 17 18" bash scripts/testing/postgres-release-matrix.sh`
      (seção 5).
- [ ] Nenhuma etapa fica na mesma janela que a ativação do Guardian.

## 4. Sequência recomendada (três releases, três pontos de retorno)

Cada etapa é um release normal do `production-blue-green-deployment.md`: Job de
migrations do candidato, slot candidato, smoke, cutover, janela de observação e
retirada do slot antigo. A produção pode receber só a etapa A, ou A+B. **Ela não
pode receber só a 000023:** C depende das tabelas e funções de B (`signature_policy`,
`scan_queue_policy`, `claim_scans`).

| Etapa          | Antes                                                        | Depois de aplicar                                                                                                                        | Ponto de retorno                                                                                                 | Abortar se                                                                                                                  |
| -------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| A (2026.11.04) | Backup restaurado; envs da seção 1                           | Job sem `ERROR:`; `schema_migrations` 105/105; smoke                                                                                     | R-A: selector para 2026.10.14 (expand-only, gate PASS)                                                           | Job com erro; lock acima do `activeDeadlineSeconds` (300 s); smoke falhando                                                 |
| B (HEAD)       | R-A estável; decisão sobre a quarentena do worker (achado 7) | 108/108; `signature_policy`, `scan_queue_policy` e `scan_capacity_policy` com `enabled=false`; os grants de `nchat_app` iguais ao ensaio | R-B: selector para 2026.11.04 (gate PASS). Schema down (000022→000020) só como procedimento separado, com backup | Lock da 000022 sobre `files.attachments` passando do orçamento; uploads presos em `pending_scan` sem decisão; erro de grant |
| C (#1244)      | R-B estável; logins dedicados (DBA) se já forem ser usados   | 111/111; `scan_receipt_policy.enabled=false`; `scan-receipt-authority.sql` só depois da ativação                                         | R-C: só antes da ativação, via `down` da 000025→000023 (ensaiado, depois do achado 1 corrigido)                  | Qualquer `ERROR:`; hook antigo executado depois de C (achado 2)                                                             |

Depois de C, a ativação do Guardian segue o runbook próprio. Depois dela, a 000023
e a 000024 não descem (achado 4): o retorno passa a ser só para frente.

## 5. Ensaio (sintético, PostgreSQL 18.6)

Executa as etapas acima sobre um banco descartável com TLS de produção (TLS 1.3
mínimo, scram-sha-256, só `hostssl`, verify-full contra uma CA temporária). Usa o
migrator do repositório em cada ref (uid 70, root read-only).

```bash
cd ~/Projects/nchat-1244
flock ~/Projects/nchat-1244-coordination/lab-heavy.lock \
  env NCHAT_PG_VERSIONS=18 \
      NCHAT_PG_RELEASE_PATH="7280865 release/2026.11.04 worktree" \
      NCHAT_PG_EVIDENCE_DIR=/tmp/nchat-release-rehearsal \
  bash scripts/testing/postgres-release-matrix.sh
```

O que o runner verifica, em ordem:

1. TLS 1.3 com verify-full aceito. Recusados: sem TLS, TLS 1.2, CA errada e nome
   fora do SAN.
2. Migração em `7280865`, carga sintética e migração em cada parada. Contagem de
   `schema_migrations` igual à árvore, linhas preservadas e qualquer `ERROR:`
   falha o ensaio.
3. Instruções da release antiga como `nchat_app` sobre o esquema novo.
4. `down` até `7280865`, reaplicação do hook antigo e diff de esquema contra o
   snapshot da `7280865` (`pg<N>-down.diff`); depois `up` de novo.
5. Logins dedicados criados depois da 000023, hook reaplicado e auditoria por
   login via TLS antes e depois de uma ativação sintética
   (`scan-receipt-policy.sql`).
6. Risco do hook antigo (achado 2) e fechamento pelo hook novo.
7. `down` recusado depois da ativação.
8. Fatos do servidor e suítes `scripts/ci/go-integration-test.sh` via verify-full
   (desligar com `NCHAT_PG_GO_INTEGRATION=false`).

Para outra base ou outro alvo, basta mudar `NCHAT_PG_RELEASE_PATH`. O primeiro
item é a produção e `worktree` é o checkout atual com os arquivos não commitados.

## 6. Diferenças observadas por versão

Matriz: 16.10 Alpine (dev), 17.11 Debian e 18.6 Debian (a mesma build da produção,
`18.6-1.pgdg13+2`).

- **Mesmo resultado nas três versões:** migrations, hook, receitas, autoridade,
  eficácia com ClamAV real e SeaweedFS (4.29, e 4.55 na 18.6), e as suítes Go
  de integração.
- **Falha que não depende da versão:** três testes de `admin-service`
  (`TestPostgreSQLConfigAuthorization_*WhileTheBodyArrives*`) devolvem 400 em vez
  de 403/401. Falham igual com e sem TLS e numa cópia limpa do HEAD, então não
  são causados pelo PostgreSQL. Tratar fora deste plano.
- **Imagem 18:** `PGDATA` passou para `/var/lib/postgresql/18/docker`, e o
  entrypoint recusa um mount em `/var/lib/postgresql/data`. Os harnesses montam
  `/var/lib/postgresql`. As suítes Go ocupam mais de 512 MiB de dados na 18.6
  (ensaio com 2 GiB).
- **17+:** privilégio `MAINTAIN` (o dono ganha `m` na ACL) e papel `pg_maintain`.
  O hook concede privilégios explícitos, nunca `ALL`, então `nchat_app` não ganha
  `MAINTAIN`.
- **18:**
  - `data_checksums` ligado por padrão no initdb (a 16 e a 17 vêm desligadas);
  - `pgcrypto` 1.4 e `citext` 1.8 (eram 1.3 e 1.6);
  - `uuidv7()` disponível, mas nenhuma migration usa;
  - aviso de depreciação ao gravar senha md5 (a produção usa scram).
- **Nas três:** `public` pertence a `pg_database_owner`, sem `CREATE` para
  `PUBLIC`. São 16 funções `SECURITY DEFINER` em `files`/`chat`, e 4 funções de
  `files` com `EXECUTE` para `PUBLIC`, as mesmas nas três versões.
