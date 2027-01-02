# Coleta de exposições: ativar, parar e recuperar (#1364, E7)

**A coleta está desligada em todos os ambientes e ninguém a autorizou.** Este documento é o
procedimento. Cumpri-lo é ato humano, e nenhum deploy, workflow ou migration o cumpre.

| Situação                             | Estado em 31/12/2026                                                 |
| ------------------------------------ | -------------------------------------------------------------------- |
| Gate implementado                    | Sim (migration `chat/000089`, scripts, serviços e scripts de deploy) |
| Gate testado                         | Em ambientes descartáveis, com PostgreSQL 16 e 18. Falta o CI e a QA |
| Aviso divulgado às pessoas           | **Não**                                                              |
| 7 dias de antecedência cumpridos     | **Não**                                                              |
| Ativação autorizada                  | **Não**                                                              |
| Ativação feita, em qualquer ambiente | **Não**                                                              |

## 1. O que precisa ser verdade

São três chaves. **Falta uma, não há coleta.**

| Chave                                           | De quem é | Onde fica                                         |
| ----------------------------------------------- | --------- | ------------------------------------------------- |
| `CHAT_MESSAGE_EXPOSURE_ENABLED`, padrão `false` | Operação  | Configuração do chat-service, por processo        |
| **Gate de coleta**, criado fechado              | Operação  | Banco (`chat.exposure_gate`), para todos os slots |
| Policy do workspace, padrão Desativados         | Workspace | Banco, pelo console administrativo                |

Além delas, a pessoa precisa **constar como avisada** do escopo da policy atual
(`chat.read_receipt_informed`).

Ligar só a variável não coleta nada: a sidebar não emite `exposure_context` e as rotas respondem
`404`. Reiniciar, publicar outra release ou mudar a configuração não abre o gate.

### Quem confere o quê

| Momento                | O que é conferido                                                                                            | Onde                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Abertura (operacional) | Tudo o que está abaixo. Lê tabelas inteiras, uma vez                                                         | `chat.exposure_gate_problems()`                |
| Cada requisição        | Gate aberto **neste** banco e pessoa avisada. Duas consultas curtas, uma vez por requisição, nunca por linha | Sidebar e `POST …/exposures`                   |
| Cada gravação          | O mesmo, e se a policy alcança a conversa                                                                    | Trigger. Vale para release antiga e SQL manual |
| Mudança de policy      | Aviso válido, se o alcance aumenta e o gate está aberto                                                      | Trigger, na transação do `PATCH`               |

A abertura recusa, dizendo todos os motivos de uma vez, quando:

- as migrations `chat/000086` a `000089` não constam, ou há alguma suja;
- um trigger, função, constraint, índice ou padrão delas falta, mudou ou está desligado. Isso inclui
  as marcas de acesso, a barreira de exclusão de conta e o padrão Desativados;
- um workspace está sem marca de acesso, ou o runtime pode escrever no gate, nos avisos ou nas marcas;
- um workspace tem policy sem aviso válido, **ainda que gravada há muito tempo**;
- a sequência oficial não está ativa ou íntegra (`message_sequence_private.verify_runtime()`, a mesma
  verificação da #1216), ou há mensagem sem `message_seq` (o universo de `verify-unread-seq.sql`);
- há exposição fora das sequências da conversa, ou de conta excluída definitivamente;
- houve restore ou reparo desde a última abertura, e ninguém respondeu por ele (§5).

**O banco não enxerga os Deployments.** Quem prova os slots é o script de produção (§3), ou o operador
em `nchat-dev`. `writer_releases` registra o que foi provado.

## 2. `nchat-dev`: checklist de ativação

Cada item precisa de evidência anexada à #1364. **Pare no primeiro que falhar.** `nchat-dev` tem um slot
só, substituído inteiro a cada deploy.

`MIGRATIONS_DATABASE_URL` é a conexão da role `nchat_migrator`, sem senha na URL (`PGPASSFILE`). Os
comandos rodam na raiz do repositório, na mesma revisão que está publicada.

- [ ] **1. Release.** O chat-service conhece o gate e está num rollout só:

  ```bash
  kubectl -n nchat-dev rollout status deployment/chat-service
  kubectl -n nchat-dev get deployment chat-service -o jsonpath='{.spec.template.metadata.annotations.nchat\.io/capability-read-exposure-gate}{"\n"}{.spec.template.spec.containers[0].image}{"\n"}'
  ```

  _Aprovação:_ `v1`, e a imagem com o digest da release. Anote o commit e o digest.

- [ ] **2. Sequência.** Ativa e com o histórico numerado (runbook de produção, "Message sequence
      activation").

  ```bash
  psql "$MIGRATIONS_DATABASE_URL" -X -f scripts/db/verify-unread-seq.sql
  ```

  _Aprovação:_ `unsequenced messages: 0`. As outras medidas são da #1221 e não decidem isto.

- [ ] **3. Aviso.** Texto aprovado, divulgado por canal que alcance todos, e **só então** registrado:
      [`read-receipt-notice-1226.md`](read-receipt-notice-1226.md), §§2 a 4.

  _Aprovação:_ o comunicado publicado, e o evento na trilha com a data real.

- [ ] **4. Destinatários.** Quem a divulgação alcançou foi registrado, a partir da lista guardada na hora, e
      quem entrou ou foi reativado depois recebeu o texto e foi registrado (mesmo documento,
      "Destinatários"). O registro do item 3 não marca ninguém. Quem faltar não impede a ativação: só não é
      coletado.

- [ ] **5. Sete dias completos** desde a divulgação, e todo o resto:

  ```bash
  psql "$MIGRATIONS_DATABASE_URL" -X -f scripts/db/verify-exposure-collection.sql
  ```

  _Aprovação:_ código de saída `0`. Ele também mostra quantos membros foram avisados.

- [ ] **6. Autorização.** Os responsáveis de Produto e de operação aprovam por escrito na #1364, com os
      itens 1 a 5 à vista. Sem isso, não siga.

- [ ] **7. Abrir o gate.** Ainda não coleta: a variável continua `false`.

  ```bash
  psql "$MIGRATIONS_DATABASE_URL" -X -v approval_ref='#1364-<comentário>' \
    -v writer_releases='dev=<commit, 40 hex>:<digest da imagem, 64 hex>' \
    -f scripts/db/open-exposure-collection.sql
  ```

  _Aprovação:_ `opened`.

- [ ] **8. Ligar a variável.** Um PR muda `CHAT_MESSAGE_EXPOSURE_ENABLED` para `"true"` em
      `infra/k8s/overlays/nchat-dev-server/configmap-patch.yaml`, com a referência da aprovação, e segue o
      deploy normal. O teste `test_prod_blue_green_scripts.sh` recusa `true` na infraestrutura: o mesmo PR
      precisa abrir essa exceção para `nchat-dev`, à vista de quem revisa.

  ```bash
  kubectl -n nchat-dev exec deployment/chat-service -- printenv CHAT_MESSAGE_EXPOSURE_ENABLED
  ```

- [ ] **9. Conferir.** Repita o verificador do item 5. Com uma conta avisada e uma não avisada:

  | Conta       | Sidebar                 | Ler uma mensagem de outra pessoa |
  | ----------- | ----------------------- | -------------------------------- |
  | Avisada     | Traz `exposure_context` | `POST …/exposures` → `204`       |
  | Não avisada | Não traz                | Nenhum envio                     |

  Acompanhe `chat_message_exposure_requests_total{result}`. `error` contínuo é falha: pare (§4).

`CHAT_READ_COUNTS_INVALIDATION_ENABLED` e `CHAT_MESSAGE_SEQ_UNREAD_ENABLED` continuam desligadas. Não
fazem parte disto.

## 3. Produção

**Não está autorizada**, e depende também da fase 5 do §13 da
[arquitetura](../architecture/chat-read-exposure-1364.md). O comando é outro, porque há dois slots:
runbook de produção, §16i. Ele prova, nos slots com pods, **inclusive o de rollback**, uma release só
que conheça o gate. Depois abre o banco, muda a configuração e reinicia os dois. Se o banco recusar, nada
muda.

Com a coleta ligada, `cutover.sh` e `rollback.sh` recusam um slot que não conheça o gate. A saída é
fechar a coleta, que é imediato e não apaga nada, e repetir.

## 4. Parar

```bash
psql "$MIGRATIONS_DATABASE_URL" -X -v reason='<motivo>' -f scripts/db/close-exposure-collection.sql
```

Não pede aprovação e pode ser repetido. Vale **na hora, em todos os slots, sem reiniciar**. Depois,
devolva a variável a `"false"` (em produção, `make prod-message-exposure ARGS="--set false"` faz os
dois, nessa ordem).

- A sidebar deixa de trazer `exposure_context`, e `POST …/exposures` responde `404`. As abas abertas
  descartam o que tinham pendente e param.
- **Nada é apagado nem renumerado.** Exposições, cursor, não lidas, policies e avisos ficam como estão.
- Um statement que já tinha sido autorizado quando o gate fechou pode terminar (T-2).
- O intervalo parado fica sem registro, para sempre. Reabrir não o preenche.
- Reabrir é repetir o §2 a partir do item 5. Contextos anteriores não voltam a valer.

**Voltar a aplicação** para uma release anterior ao gate é seguro para os dados: os triggers ficam no
banco. Uma release anterior continua a emitir `exposure_context`, mas nada é gravado sem o gate aberto e a
pessoa avisada. Mesmo assim, feche antes.

**Down da `000089`.** Recusa com o gate aberto. Sem ela, uma release anterior coleta só com a variável:
confira que está `false` em toda parte. Ele não toca em exposições, mas apaga quem foi avisado; o aviso
continua na trilha e precisa ser registrado de novo. **Não há motivo operacional para rodá-lo.** Os das
`000078`, `000079` e `000086` com dados seguem proibidos.

## 5. Restore, snapshot e PITR

**O valor restaurado não é autorização.** Enquanto a recuperação durar, a coleta fica fechada. Antes de
admitir qualquer tráfego, como `nchat_migrator` e nesta ordem:

1. **Isole.** Nenhum pod do chat-service ligado ao banco restaurado, e o banco antigo fora do ar ou sem
   acesso.
2. **Sequência.** Num restore lógico, a recuperação oficial: `recover-message-seq-restore.sql`, com a
   prova do backup, e depois `grant-runtime.sql`. Mensagens, contadores e exposições têm de vir **do
   mesmo snapshot**.
3. **Invalide os contextos e feche o gate:**

   ```bash
   psql "$MIGRATIONS_DATABASE_URL" -X -f scripts/db/invalidate-exposure-contexts.sql
   ```

4. **Repita as exclusões definitivas** feitas depois do backup, conta por conta (runbook de produção,
   §3b.7.3). A lista vem de quem as executou: ela não está no backup.
5. **Repita os registros de aviso e de destinatários** feitos depois do backup, com as datas reais. Sem eles, as pessoas
   voltam a constar como não avisadas, que é o lado seguro.
6. **Confira as policies.** Uma redução feita depois do backup voltou atrás. Refaça-a.
7. **Verifique.** `verify-exposure-collection.sql` deve apontar só `recovery:`. Qualquer outro motivo
   precisa ser resolvido.
8. Só então admita tráfego, com a coleta **fechada**.
9. Para reabrir: nova autorização, e o item 7 do §2 com `-v restore_ref='<registro da recuperação>'`.

### O que é garantido e o que depende de você

| Situação                                             | Quem protege                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Restore lógico, em outro banco ou cluster            | **Automático:** o gate só vale no banco em que foi aberto (OID e identificador do cluster), e reabrir exige `restore_ref`       |
| Snapshot de disco, PITR ou cópia física              | **Só o procedimento.** A identidade é a mesma, e o banco volta aberto se estava aberto. O isolamento e o passo 3 são o controle |
| `TRUNCATE`, ou manutenção com os triggers desligados | **Só o procedimento.** Rode o passo 3                                                                                           |
| Contas excluídas depois do backup                    | **Só o procedimento.** A abertura recusa exposições de contas que o banco **sabe** excluídas; as que ele esqueceu, não          |
| Avisos registrados e depois desmentidos              | **Só o procedimento.** O banco confere o que foi declarado                                                                      |

## 6. Manutenção

- **Uma migration que mude algum objeto das `000086` a `000089`** precisa terminar com
  `UPDATE chat.exposure_gate SET controls = chat.exposure_controls()`, na mesma transação e revista
  como parte dela. Sem isso, a próxima abertura recusa. O mesmo vale para uma troca de versão principal
  do PostgreSQL que reescreva as definições. Nunca faça isso para contornar uma recusa.
- **Um fluxo futuro de exclusão de conta** precisa chamar `ExposureRemover` e guardar, fora do banco,
  a lista do passo 4 do §5. Hoje não há esse fluxo, e nenhum endpoint foi criado
  ([arquitetura](../architecture/chat-read-exposure-1364.md), §8.3).
- **Trilha.** Abrir e fechar gravam `admin.policy.read_receipts.collection` em
  `auth.admin_audit_events`, com a referência, as releases e a role.
