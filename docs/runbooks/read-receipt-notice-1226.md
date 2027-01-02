# Aviso de confirmação de leitura: texto, divulgação e registro (#1226, T-6)

**Nenhum aviso foi divulgado e nenhum registro foi feito.** A coleta está desligada em todos os
ambientes. Este documento diz o que fazer antes de ligá-la; cumprir estes passos não a autoriza. O
gate completo está em
[`chat-read-exposure-1364.md`](../architecture/chat-read-exposure-1364.md), §13.

## 1. Quando é preciso

Antes de cada um destes atos, no workspace em que ele vale:

| Ato                                                                            | Escopo que o aviso precisa cobrir |
| ------------------------------------------------------------------------------ | --------------------------------- |
| Ligar a coleta, com uma policy já gravada, ainda que há muito tempo            | O modo gravado e a lista nominal  |
| Ampliar o modo (`direct` → `direct_and_groups` → `direct_groups_and_channels`) | O modo novo                       |
| Ligar a lista nominal (`reader_names`)                                         | O modo atual, **com nomes**       |

Reduzir o modo ou desligar nomes não pede aviso. Voltar a ampliar pede um que cubra o escopo novo; um
aviso anterior mais amplo serve, se o texto ainda for verdadeiro.

**Antecedência mínima: 7 dias corridos** (168 horas) entre a divulgação e o ato. Não se pede ciência
individual.

## 2. Texto

A versão identifica o texto exato que foi divulgado. Mudou o texto, muda a versão. Guarde o texto
publicado junto do comunicado. Escolha as linhas marcadas conforme o escopo.

> **Confirmação de leitura no NChat**
>
> A partir de **[data]**, o NChat passará a registrar quais mensagens apareceram na sua tela em
> **[conversas diretas | conversas diretas e grupos | conversas diretas, grupos e canais]** do
> workspace **[nome]**.
>
> - **O que é registrado.** Que uma mensagem de outra pessoa ficou visível na sua tela, com o NChat
>   em foco, por pelo menos meio segundo. Não registramos quanto tempo você leu, nem de onde. O
>   registro não prova que você leu ou concordou.
> - **O que não gera registro.** Marcar tudo como lido, receber a mensagem ou a notificação, ou
>   mensagens que não chegaram a aparecer.
> - **Quem vê.** Só quem escreveu a mensagem, enquanto tiver acesso à conversa. Administradores não
>   têm acesso a esses registros por serem administradores.
> - **Conversas diretas.** A confirmação identifica você, porque só há uma outra pessoa. É o único
>   caso em que guardamos o horário, com precisão de minuto.
> - **Grupos e canais.** O autor vê **quantas** pessoas viram. _[Sem nomes:]_ Os nomes não são
>   mostrados, mas em grupos pequenos a quantidade pode permitir deduzir quem viu. _[Com nomes:]_ O
>   autor também vê **os nomes** de quem ainda tem acesso à conversa, inclusive de leituras já
>   registradas antes desta mudança.
> - **Por quanto tempo.** Enquanto a conversa existir. Sair da conversa não apaga o registro: você
>   continua contado, sem ser identificado. A exclusão definitiva da sua conta apaga os seus
>   registros. Cópias de segurança seguem o prazo próprio delas.
> - **Leituras anteriores.** Nada é registrado sobre o que você viu antes de [data].
>
> Dúvidas: **[contato responsável]**.

Ao ampliar o modo ou ligar nomes depois, use o mesmo texto e diga no início o que mudou. Troque
também a última linha, que só vale para a primeira ativação.

## 3. Divulgação

Reaproveita os canais que já existem. Não há plataforma nova.

1. O responsável de Produto aprova o texto e a versão. Se a instituição tiver um encarregado de
   dados, ele também revisa.
2. O texto é publicado por um canal que alcance **todas** as contas ativas do workspace: comunicado
   no canal geral, que reúne os membros, e e-mail institucional para quem não o acompanha ou é
   convidado (guest) sem acesso a ele.
3. "Novidades" (What's New) pode complementar e **não serve sozinha**: mostra só a edição mais
   recente, uma vez por pessoa, para todos os workspaces, e não sabe quando alguém a viu.
4. A data que conta é a do **último** canal usado, quando todos já tinham o texto à disposição.
5. **No momento da divulgação, guarde a lista de quem ela alcançou,** por workspace: os destinatários do
   e-mail e os membros que tinham acesso ao canal. É a evidência do registro abaixo. Montá-la depois,
   pelos membros atuais, incluiria quem estava suspenso ou ainda não era membro.

### Destinatários

**Enquanto a entrega a uma pessoa não for registrada, nada dela é coletado.** O registro do aviso (§4)
não marca ninguém: ser membro, em qualquer data, não prova que a pessoa recebeu o texto. Criar a conta,
reativá-la ou entrar também não. Ninguém precisa confirmar nada.

| Quem                                                                                      | De onde vem o registro                                                        | `delivered_at`                 |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------ |
| Alcançado pela divulgação                                                                 | A lista guardada no passo 5                                                   | O `published_at` do aviso (§4) |
| Conta nova, convidado, conta criada por SSO, membro admitido em outro workspace ou depois | O texto em vigor, que acompanha o convite ou as instruções de primeiro acesso | Quando o texto foi entregue    |
| Suspenso durante a divulgação e reativado depois                                          | O texto em vigor, entregue na reativação                                      | Quando o texto foi entregue    |

Os dois últimos não têm 7 dias a esperar, mas o aviso precisa chegar **antes** da primeira coleta. Depois
do registro do §4, e só para quem **já é membro ativo**:

```bash
psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v notice_version=<versão em vigor> \
  -v recipients='<e-mail>,<e-mail>' -v delivered_at='<data com fuso>' -v channel='<como foi entregue>' \
  -v responsible_email=<conta de quem entregou> \
  -f scripts/db/record-read-receipt-notice-recipients.sql
```

Com uma lista longa, um e-mail por linha, use `-v recipients="$(paste -sd, lista.txt)"`, em lotes de até
mil. Quem saiu ou está suspenso faz o lote inteiro ser recusado: retire-o da lista. Se ele voltar, registre-o
então, com a data em que recebeu o texto. Repetir um registro não muda a cobertura, só acrescenta à trilha.

A versão precisa ter sido registrada pelo §4 naquele workspace, e o escopo é o dela. Se um dos e-mails não
for de membro ativo, nada é gravado. A trilha recebe um evento
`admin.policy.read_receipts.notice_delivered` por pessoa, com o id e sem o e-mail. Se depois a policy for
ampliada além do que a pessoa soube, a coleta dela para até um novo aviso.

## 4. Registro

Só **depois** da divulgação, e só do que aconteceu. O script grava um evento
`admin.policy.read_receipts.notice` na trilha administrativa (`auth.admin_audit_events`), com versão,
workspace, escopo, data, canal e responsável. O e-mail serve para achar a conta do responsável e não é
gravado.

```bash
psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v notice_version=<versão> \
  -v mode=<direct|direct_and_groups|direct_groups_and_channels> -v reader_names=<true|false> \
  -v published_at='<data com fuso, ex. 2027-02-01T09:00:00-03:00>' -v channel='<onde foi publicado>' \
  -v responsible_email=<conta de quem divulgou> \
  -f scripts/db/record-read-receipt-notice.sql
```

**Ele não marca ninguém como avisado.** Vale para as 168 horas e para o escopo. Em seguida, registre os
destinatários (§3), ou nada será coletado.

`mode` e `reader_names` são o escopo mais amplo que **o texto** descreveu. O script recusa data futura,
workspace ou responsável desconhecido e campo vazio. Ele não muda policy, capability nem receipt, e
não há como desfazer um registro: um erro se corrige com um novo, e o erro é anotado no comunicado.
Um registro com escopo ou data mais favoráveis que os reais libera o verificador indevidamente;
nesse caso, não ative e escale.

O evento aparece no console em Auditoria, sem os detalhes. Para vê-los:

```sql
SELECT occurred_at, actor_user_id, metadata FROM auth.admin_audit_events
WHERE action = 'admin.policy.read_receipts.notice' ORDER BY occurred_at DESC;
```

## 5. Verificação

```bash
# Todos os workspaces, com a policy que está gravada. Antes de ligar a capability.
psql "$MIGRATIONS_DATABASE_URL" -f scripts/db/verify-read-receipt-notice.sql

# Um workspace, com a policy que ele vai ter. Antes de ampliar ou de ligar nomes.
psql "$MIGRATIONS_DATABASE_URL" -v workspace=<slug> -v mode=<modo> -v reader_names=<true|false> \
  -f scripts/db/verify-read-receipt-notice.sql
```

Sai com `0` se há aviso com aquele escopo e 7 dias completos, e com `3` se não há, dizendo quais
workspaces faltam. Ele confere o que foi declarado; não prova que as pessoas receberam o texto.

## 6. O que o sistema impede

| Momento                                 | O que acontece                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Abrir o gate de coleta                  | Recusa se algum workspace tem policy sem aviso válido, inclusive as configuradas antes                                                          |
| Ampliar a policy ou ligar nomes         | Com o gate aberto, `PATCH /policies/read-receipts/{workspaceID}` responde `409`, na transação. Com ele fechado, aceita: a abertura julga depois |
| Reduzir ou desativar                    | Sempre aceito                                                                                                                                   |
| Coletar de quem não consta como avisado | Não coleta, e o NChat funciona normalmente                                                                                                      |

A regra das 168 horas e do escopo está num lugar só, `chat.read_receipt_notice_covers` (migration
`chat/000089`), e o verificador do §5 pergunta a ela. Ativar, parar e recuperar:
[`read-exposure-rollout-1364.md`](read-exposure-rollout-1364.md).

O banco confere o que foi **declarado**. Um registro falso libera a coleta indevidamente, e só quem
registra pode evitar isso.
