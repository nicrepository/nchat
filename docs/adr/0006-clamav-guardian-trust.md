# ADR-0006 — Fronteiras de confiança do Guardian

## Status

Implementado para validação isolada. A ativação continua bloqueada até provar
a separação de identidades, a integridade do objeto armazenado e o procedimento
de chaves e gerações nos ambientes GitOps.

## Decisão

Usar TLS 1.3 mútuo no protocolo HTTP Guardian. O cliente e o servidor
validam a cadeia com bundles explicitamente montados, o uso de chave
correspondente ao seu papel e um SAN DNS exato do peer. Os certificados e
chaves são entregues pela plataforma. A aplicação não emite credenciais.
O cliente de aplicação recusa configuração incompleta e sempre usa HTTPS.
O listener autenticado pode ser ensaiado com o engine real em isolamento.
A habilitação pelo executável operacional continua dependente da fronteira
de persistência e da homologação de readiness e credenciais.

O Guardian emite um JWS compacto Ed25519, com algoritmo `EdDSA`, tipo
`nchat-av-receipt-v2`, emissor `nchat-clamav-guardian` e `kid` protegido.
A semente privada só é montada no Guardian. O PostgreSQL mantém 32 bytes da
chave pública por identificador, validade e estado de revogação. A versão 2
exige a representação JSON canônica gerada pelo contrato tipado e base64url sem
padding. O verificador recusa campos repetidos, ausentes ou extras, algoritmo
divergente, outros emissores e mensagens acima de 2048 bytes.

O worker envia a prova por mTLS para um processo `receipt-verifier` separado.
Só esse processo usa um login associado a `nchat_scan_verifier`. Dentro de
uma única transação, ele obtém e bloqueia a chave pública autorizada, verifica
Ed25519, confere o contexto e executa `files.persist_scan_receipt`. O banco
compara o digest e tamanho com o registro de ingestão, valida política, época,
workspace, anexo, claim, lease, janela de 30 segundos e geração autorizada.
Fencing e checagem de estado impedem replay. Uma requisição sem prova só é
aceita para rejeitar estruturalmente sob um claim atual.

O PostgreSQL 16/17 oferece `pgcrypto` para hash e HMAC. A extensão disponível
carece de uma API de verificação Ed25519. A implementação usa a biblioteca
padrão do Go na autoridade isolada, sem extensão adicional ou integrações com
KMS não provisionadas. O PostgreSQL confia na identidade do verificador
quanto à autenticidade da assinatura. Comprometimento completo desse processo
ou de seu login permite submeter vereditos para claims válidos dentro dos
limites transacionais do banco e fica fora da garantia.
[Documentação do PostgreSQL 16](https://www.postgresql.org/docs/16/pgcrypto.html)
· [Documentação do PostgreSQL 17](https://www.postgresql.org/docs/17/pgcrypto.html).

O digest autoritativo é o SHA-256 do plaintext entregue ao cifrador NCF1 no
upload autorizado. A ingestão persiste o digest junto à quarentena e o banco
congela a identidade e o vínculo do objeto. Para arquivos aprovados sob essa
política, download, Range, áudio e geração de preview validam integralmente
esse digest antes de liberar bytes. O processo captura um único snapshot NCF1
cifrado em arquivo temporário desvinculado, valida o EOF autenticado e abre
somente o snapshot validado. A entrega de previews armazenados também verifica
o selo do original antes de oferecer o derivativo. A autenticação NCF1
existente protege a identidade do próprio derivativo.

### Autoridade PostgreSQL

| Identidade                            | Antes                                                                        | Depois da ativação da política de recibos                                                                  |
| ------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| API e outros serviços com `nchat_app` | DML operacional compartilhado, execução do contrato legado conforme política | DML operacional sujeito às triggers existentes, sem execução das funções de veredito, claim e retry        |
| Ingestão `nchat_file_ingest`          | Identidade compartilhada da API                                              | Herda o contrato operacional de API e pode selar o digest apenas na finalização do upload                  |
| Scanner `nchat_scan_worker`           | Identidade compartilhada                                                     | Colunas necessárias às métricas da fila, mais claim e retry. Sem execução de vereditos ou DML amplo        |
| Guardian                              | Sem conexão SQL                                                              | Emite recibo com chave dedicada e continua sem conexão SQL                                                 |
| Migrator e administração              | Ownership, políticas e grants                                                | Mesma fronteira, também proprietária das chaves públicas, da política de recibos e do registro de gerações |
| `PUBLIC`                              | Sem acesso útil às operações de veredito da Entrega C                        | Sem `EXECUTE` nas funções novas de decisão nem acesso ao registro privado                                  |

A role `nchat_scan_verifier` executa somente o lookup da chave pública e a
persistência fenced. A role fica sem DML nas tabelas de anexos, chaves ou
política e sem autoridade de claim. O worker tampouco herda a role verificadora.

O hook geral restaura somente os privilégios autorizados na mesma transação
em que aplica os grants comuns. As funções de aprovação usam nomes
qualificados e `search_path=pg_catalog,files,pg_temp`. Auditar acesso a schemas,
`PUBLIC`, ownership, memberships e possibilidade de `SET ROLE` com os
logins reais antes da ativação.

## Ameaças e testes

| Ator e precondição                                     | Impacto                                                               | Controles existentes                                                        | Controle nesta etapa ou proposto                          | Evidência e risco residual                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| A. Cliente externo com upload                          | Entregar bytes antes de inspeção ou alterar metadados                 | Autorização multi-tenant, leitura completa, inspeção estrutural, quarentena | Preservados                                               | Eficácia com benigno, EICAR, download e preview. Corpus conhecido delimita a prova                                 |
| B. Pod com alcance interno                             | Solicitar scans ou responder como Guardian                            | NetworkPolicy e Service privado                                             | mTLS exige cadeia e SAN exatos de cliente e servidor      | Handshakes negativos locais. CNI e autorização Kubernetes pendentes                                                |
| C. Intermediário com controle de rota                  | Ler ou alterar bytes e veredito                                       | Proxy e redirects desabilitados                                             | TLS 1.3, autenticação mútua e sem downgrade de transporte | Servidor sem cadeia/SAN e HTTP plaintext recusados. A chave e a CA continuam na fronteira de confiança             |
| D. Serviço com credencial SQL compartilhada            | Atingir operação de aprovação                                         | Constraints, checks de políticas e fencing                                  | Revogação transacional no cutover e role dedicada         | Auditoria por função/role após migration e grant. Ambientes ativos ainda aguardam cutover                          |
| E. Worker com identidade autorizada                    | Submeter evidência falsa, trocar conteúdo ou reaproveitar outro claim | Timestamp, estado e fencing transacional                                    | Recibo verificado no banco contra seal de ingestão        | Snapshot integral protege a entrega. Isolamento de rotas de storage e inspeção estrutural são fronteiras distintas |
| F. Owner de migrations, administrador do cluster ou nó | Alterar credenciais, política, rede ou autoridade                     | Fronteira administrativa                                                    | Provisionamento com revisão e acesso mínimo               | Comprometimento da autoridade administrativa fica fora da garantia                                                 |

## Alternativas e trade-offs

NetworkPolicy reduz alcance e consumo de capacidade. mTLS protege transporte e
autentica consumidor e scanner. Separar a role protege contra uso de credencial
de outro serviço. Um registro de gerações comprova que o snapshot é autorizado.
O recibo protege a decisão antimalware contra um worker comprometido que
não controla o Guardian, o registro de ingestão ou o storage. A inspeção
estrutural continua no worker e não constitui uma garantia independente contra
esse mesmo ator. A verificação assimétrica opera no verificador com credencial própria. O banco conserva a autoridade transacional.

## Operação e rollback

A plataforma deve indicar o emissor privado autorizado, os bundles por
ambiente, os SANs exatos esperados, o modelo de montagem e o responsável por
renovação e revogação. O cliente e o servidor carregam material na inicialização.
Planejar sobreposição de raízes e reinício explícito em ambos os lados, testar
expiração e credenciais incoerentes, e remover a raiz anterior após verificar
as duas versões. Revogação emergencial exige retirar a confiança ou a identidade
no emissor e reiniciar os consumidores conforme a política aprovada. Não há
promessa de consulta a revogação em tempo real.

As probes kubelet precisam de desenho compatível com autenticação mútua no
endpoint de scan. Validar readiness usando uma sonda local sem exposição
remota ou cliente com identidade autorizada. Preparar o contrato e a
persistência de forma aditiva, drenar writers N antigos, validar o N/N+1
com os dois slots e só então retirar caminhos anteriores. Rollback de tráfego
exige um binário que fale Guardian autenticado e honre a versão da política
fenced. Qualquer incompatibilidade mantém anexos em quarentena.

[Remediação da Entrega B](../architecture/clamav-signatures-1129-remediation.md)
· [Handoff da #1244](../runbooks/clamav-guardian-rollout-1244.md)

## Atualização de 01/12/2026: Operação 2

### Registrador de gerações

A autorização de gerações deixa de ser manual. O registrador é um modo
(`--mode=register`) do helper `clamav-signatures` que roda como CronJob. Ele usa
um login próprio, membro somente de `nchat_signature_registrar`, e tem `EXECUTE`
apenas em duas funções `SECURITY DEFINER` da migration 000025:

- `files.register_signature_generation`;
- `files.retire_superseded_signature_generations`.

Ele não aprova anexos, não persiste recibos, não lê nem grava chaves ou
políticas, não revoga gerações e não concede privilégios. As funções recusam
uma sessão que pertença a outra identidade do NChat. O banco impõe formato,
engine aprovado, frescor, rejeição de timestamp futuro, ausência de downgrade e
idempotência, e não permite reautorizar uma geração revogada. A revogação fica
com o migrator.

| Ator e precondição          | Impacto                                                                                                                               | Controle                                                                                                             | Risco residual                                                                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G. Registrador comprometido | Registrar uma geração com metadados válidos sem verificar os CVDs, aposentar a geração anterior antes do prazo ou deixar de registrar | Login exclusivo, sem DML, sem Internet; verificação `sigtool` e `clamscan` numa cópia imutável; invariantes no banco | O banco não verifica a assinatura RSA da Talos. Aprovar um arquivo malicioso exige também um Guardian comprometido, o que já está fora da garantia. Não registrar causa indisponibilidade, mas o sistema falha fechado |

### PKI e Filer

A CA interna tem name constraints críticas (`nic-labs.com`, `192.168.0.0/16`,
`pathlen:0`). Por isso os SANs passam a ser `*.NAMESPACE.k3s.nic-labs.com`.

- **Guardian e verificador:** já separavam o endereço discado da identidade
  esperada.
- **Cliente do Filer:** passa a fazer o mesmo com
  `SEAWEEDFS_FILER_TLS_SERVER_NAME`, que é obrigatória no modo protegido. A
  única âncora é o bundle configurado, com TLS 1.3 e SAN exato.
- **Limite do JWT:** o JWT do Filer protege só o HTTP. O gRPC e o
  master/volume continuam sem autenticação, e a NetworkPolicy é o controle
  primário. Habilitar mTLS no gRPC fica como defesa em profundidade numa fase
  posterior.
