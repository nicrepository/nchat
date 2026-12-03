# Handoff GitOps para o Guardian do ClamAV (#1244)

A promoção permanece bloqueada. O gate `Infra / Kubernetes` reprova o contrato
dos overlays ativos enquanto o file-service exigir Guardian e a plataforma
entregar clamd direto. A candidata da Entrega B e seu patch de política são
templates inativos. O render de teste usa dados sintéticos e termina localmente.

## Diagnóstico no baseline

O baseline de `origin/develop` foi `49081d6b94abff8a2b2f15ff45df97a222558e61`.
O worker chama `scanner.NewGuarded`. Endereço vazio ou timeout não positivo
falham na construção. Idade ausente vira zero e também aborta a construção antes
de uma conexão. Com idade positiva isoladamente, o cliente tentaria
`POST http://clamav:3310/scan` num daemon TCP. O file-service preserva
`pending_scan` até a persistência de um veredito válido. [Startup do worker](../../services/file-service/internal/app/app.go#L384)
· [Leitura da idade](../../services/file-service/internal/config/config.go#L776)
· [Cliente Guardian](../../services/file-service/internal/scanner/guarded.go#L33)
· [Persistência](../../services/file-service/internal/service/malware_scan_service.go#L505)

| Recurso               | nchat-dev                                               | Produção                                                     | Entrega pendente                                                                                                               |
| --------------------- | ------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Guardian              | `nchat-dev-server` renderiza `clamav:3310` TCP          | `k3s-prod/shared` renderiza o mesmo serviço TCP              | Uma réplica Recreate por namespace. API HTTP `POST /scan`, `GET /readyz` e `GET /healthz`. clamd privado por socket Unix       |
| Scanner obrigatório   | `true`, timeout de 300 s                                | `true`, timeout de 300 s nos dois slots                      | Manter timeout, lease, fencing e quarentena                                                                                    |
| Updater               | Ausente                                                 | Ausente                                                      | CronJob FreshClam com `Forbid` e validação/ativação atômica de CVDs                                                            |
| ConfigMap e idade     | `nchat-config`, idade ausente                           | `nchat-config` compartilhado, idade ausente                  | Aplicar patch de idade e referência aprovadas pelo mesmo registro. A proposta anterior de 48 h segue sem aprovação             |
| PVC e StorageClass    | Seed da imagem em `emptyDir`                            | Seed da imagem em `emptyDir`                                 | Candidata pede PVC de 8 GiB RWX. A classe e a semântica de montagem ainda precisam de homologação                              |
| Identidade Kubernetes | Daemon legado                                           | Daemon legado compartilhado                                  | Contas dedicadas `clamav-consumer` e `clamav-updater`, sem token ou RBAC adicional. Identidade autenticada do scanner pendente |
| NetworkPolicy         | Apps de arquivos acessam a porta 3310                   | Mesma política para os dois slots                            | Guardian interno sem egress. Updater sem ingress, DNS kube-dns e somente TCP/443 para o mirror aprovado                        |
| Mirror                | Ausente                                                 | Ausente                                                      | Mirror privado HTTPS de CVDs completos, com CA, DNS, destinos e firewall aprovados                                             |
| Imagens               | Engine legado por digest                                | Mesmo engine legado por digest                               | Publicar e verificar helper para a arquitetura dos nós e revisar digest do engine                                              |
| Capacidade            | Requer medição e cotejo com quota do dev                | Requer medição com os dois slots ativos e janela de rollback | Preservar orçamento do scanner e validar updater, PVC, scratch e pools concorrentes                                            |
| GitOps                | Atualização de imagens no repositório de infraestrutura | Release prepara slot inativo e mantém o tráfego              | Infraestrutura compartilhada e política de banco verificadas antes da release posterior à #1167                                |

O mesmo endereço interno pode ser preservado **para clientes Guardian** se o
Service selecionar exclusivamente o HTTP do Guardian. Porta aberta e PING do
daemon comprovam apenas o protocolo TCP atual. Ambos os slots carregam o
`nchat-config` compartilhado. O preparo de release trabalha com o slot
candidato. Aplicar `shared` completo por cima de um seletor estável já ativo
pode restaurar o valor de bootstrap blue. Limitar o delta às dependências do
scanner, preservando os seletores observados no ambiente. [Overlay dev](../../infra/k8s/overlays/nchat-dev-server/configmap-patch.yaml#L36)
· [Overlay produção](../../infra/k8s/overlays/k3s-prod/shared/configmap-patch.yaml#L46)
· [Bootstrap de produção](../../scripts/deploy/nchat-prod/bootstrap.sh#L129)
· [Publicação GitOps dev](../../scripts/deploy/nchat-dev/gitops-publish.sh#L91)

## Decisão de segurança pendente

| Estado             | Controle ou evidência                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existente          | Validação local de CVD/manifesto e frescor, geração imutável, snapshot e teste sintético no Guardian, watermark de relógio, corpo lido até EOF e veredito com evidência                                        |
| Existente          | PostgreSQL revalida política e evidência com fencing. `nchat_app` tem execução da função autorizada e leitura da política. O contrato confia na origem dos campos enviados                                     |
| Testado localmente | Protocolo, divergência de idade e referência, presença de recursos e regras aditivas de rede. A asserção de configuração não demonstra enforcement do CNI                                                      |
| Previsto           | Mirror isolado, PVC homologado, bootstrap de geração válida, identidade rotacionável e autorização de aprovação sob fronteira explícita                                                                        |
| Pendente           | Autenticação mútua e integridade verificável da origem da evidência. O executável atual exige `--isolated-synthetic-approved` para servir. A flag pertence aos testes isolados e impede promoção por manifesto |
| Externo            | Identidades, emissão, revogação e rotação, regras efetivas de CNI, permissões de criar Pods/editar Endpoints, grants herdados, StorageClass e relógios dos nós e banco                                         |

As regras de rede restringem alcance e consumo de capacidade. Um intermediário
capaz de interpor tráfego continua sendo uma ameaça para HTTP sem autenticação.
A credencial runtime compartilhada também cruza a fronteira de persistência
quando a função recebe campos formalmente válidos. Etiquetas de Pods, tokens
transportados por HTTP e hashes declarados pelo próprio worker não comprovam a
origem da resposta. [SEC-B-002](../architecture/clamav-signatures-1129-remediation.md#sec-b-002--fronteira-de-confiança-ainda-bloqueante)
· [Grants versionados](../../scripts/db/grant-runtime.sql#L30)
· [Modo de operação do executável](../../services/file-service/cmd/clamav-signatures/main.go#L39)

A decisão de plataforma e AppSec precisa cobrir as duas fronteiras. mTLS com
identidade aprovada autentica o transporte e protege os bytes decifrados contra
interposição. Segregar a autoridade de aprovação protege contra credenciais
compartilhadas de outros serviços. Caso o modelo inclua comprometimento da
credencial do próprio worker autorizado, a opção é exigir recibo verificado
pela autoridade de persistência, vinculado aos bytes, ao anexo e ao token do
claim, com chave do Guardian e verificação de geração autorizada. Um registro
de gerações ajuda a recusar snapshots desconhecidos, mas não comprova que um
scan específico ocorreu. A seleção dos controles, o provisionamento, a
rotação, a revogação e o rollback continuam sujeitos a decisão humana.

## Da candidata para o GitOps

1. Registrar aprovação de SEC-B-002, idade, referência e procedimento de
   persistência. A mesma fonte deve materializar a idade em `nchat-config` e
   `files.signature_policy.max_age_seconds`. O patch inativo também transporta
   a referência de aprovação. O render descartável comprova que ambos os
   helpers podem ler essa chave com `configMapKeyRef` e passá-la como
   `--max-age=$(FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS)s`. Conferir idade e
   referência do banco por consulta somente leitura. O banco vigente usa
   `approval_reference`, sem número de versão independente da política B.
   Conferir também fontes `envFrom` vindas de Secrets e reiniciar os
   consumidores explicitamente quando o valor do ConfigMap mudar. [Patch inativo](../../infra/k8s/candidates/clamav-signatures/rollout-policy-patch.yaml.in)
   · [Política de banco](../../migrations/files/000020_signature_freshness.up.sql#L5)
2. Publicar o helper aprovado no registry definido pela plataforma. O
   Dockerfile instala binário 0500 com UID/GID 100:101 e entrypoint
   `/clamav-signatures`. A build local produz somente
   `nchat-clamav-signatures:local-test`. O helper está fora do inventário do
   pipeline de release. A consulta ao pacote GHCR esperado retornou 404 e a
   imagem local inspecionada é amd64. Confirmar publicação acessível por digest,
   arquitetura de cada nó, proveniência, acesso de pull e hardening. Revisar o
   digest do engine antes de promover, conforme os achados registrados na
   remediação. [Dockerfile](../../infra/docker/clamav-signatures/Dockerfile)
   · [Build local](../../scripts/testing/build-clamav-signatures-local.sh)
   · [Inventário da release](../../scripts/deploy/nchat-dev/images.txt)
3. Qualificar a StorageClass e a retenção. Para preservar a candidata, usar
   RWX homologado. RWO pode permitir os dois Pods no mesmo nó, mas requer
   afinidade, binding e montagem simultânea comprovados no provisionador real.
   Co-localizar no mesmo Pod exige reavaliar isolamento de egress, porque
   NetworkPolicy atua por Pod. Testar com o mesmo UID/GID, monta somente leitura
   para gerações do consumidor, ack de escrita, exclusão de locks EX/SH entre
   os dois Pods, rename/fsync, recuperação após interrupção, retenção,
   rollback e limpeza sem afetar a geração carregada. Reusar o procedimento de
   qualificação em PVC dedicado. [Remediação de storage](../architecture/clamav-signatures-1129-remediation.md#sec-b-007--homologação-distribuída)
   · [Semântica de acesso do Kubernetes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes)
4. Aprovar o mirror e o contrato de firewall. O helper usa `PrivateMirror`,
   `ScriptedUpdates no`, `TestDatabases yes`, exige HTTPS e rejeita hosts
   `*.clamav.net`. A mudança para CDN oficial exigiria rever esse contrato.
   Homologar DNS, certificados, suporte HTTP Range e entrega de main/daily/bytecode
   em CVDs completos. Documentar titular do egress, IP efetivamente autorizado
   e procedimento de alteração junto ao firewall e à NetworkPolicy. Para DNS
   dinâmico, validar controle gerenciado ou saída por endpoint aprovado. O
   template B atual aceita um único IP `/32` ou `/128` e não resolve essa
   operação sozinho. Testar falhas de DNS, TLS, egress e base incompleta.
   [Implementação FreshClam](../../services/file-service/cmd/clamav-signatures/main.go#L76)
   · [Mirror privado do ClamAV](https://docs.clamav.net/appendix/CvdPrivateMirror.html)
5. Validar capacidade antes da publicação. O orçamento atual da candidata é
   500m/1536Mi solicitados e 1250m/3Gi de limite no Guardian, com scratch de
   2 GiB e limite efêmero de 4 GiB. O updater solicita 100m/256Mi e tem limites
   de 500m/3Gi, scratch de 1 GiB, limite efêmero de 2 GiB e janela de 1.200 s.
   Incluir init containers, PVC, concorrência com a publicação e ambos os
   slots nas quotas. Manter timeout de 300 s, lease de 330 s, engine de 420 s,
   MaxThreads 4 e a reserva global da Entrega E quando aplicável. Validar
   startup, RSS, I/O, CPU throttling, limites de scans, alertas e drain
   gracioso antes de ajustar capacidade. [Runbook de capacidade](clamav-capacity-isolation-1129.md)
6. Publicar as dependências no GitOps de dev e na camada compartilhada de
   produção em mudança de plataforma aprovada. Preservar namespace, labels,
   seletores de tráfego e isolamento. Aplicar SAs, políticas, PVC e updater
   antes de iniciar o Guardian. Validar a primeira geração e a leitura
   autenticada do Guardian. Coordenar as transições de banco e de consumidores
   combinados antes de habilitar o novo protocolo. A automação de imagens não
   aplica a migração da camada compartilhada nem reinicia Pods por mudança
   isolada de ConfigMap. [Preparação de produção](../../scripts/deploy/nchat-prod/deploy-release.sh)
   · [Sequência detalhada da Entrega B](clamav-signatures-1129.md#sequência-de-rollout--depende-de-autorização-futura)
7. Exigir startup real, benigno de `pending_scan` a download com bytes
   idênticos, EICAR rejeitado com download/Range/preview bloqueados, idade
   expirada, indisponibilidade e recuperação com fencing. Registrar identidade,
   digest em execução, política, geração, atraso de fila, readiness e eventos
   de falha. Validar coexistência e rollback antes de promover a release
   posterior à #1167.

## Rollback

Rollback de tráfego seleciona uma versão que já demonstrou compatibilidade
com Guardian, a política ativa e o schema com fencing. Antes de substituir o
scanner TCP, a plataforma precisa planejar a drenagem de **ambos** os slots que
ainda executam worker legado, inclusive o slot sem tráfego. A versão anterior à
#1167 usa TCP e não oferece rollback funcional direto para um Service que
serve HTTP. Se não houver versão de rollback compatível, manter os anexos em
quarentena durante a contenção ou a manutenção coordenada. Preservar PVC,
relógio, política ativa e reservas. A troca de tráfego não é autorização para
downgrade de schema ou de protocolo. [Rollback da Entrega B](clamav-signatures-1129.md#rollback-e-recuperação)
· [Rollback de capacidade](clamav-capacity-isolation-1129.md#rollout-e-rollback-futuros--exigem-autorização)

## Reprodução

```bash
PYTHONDONTWRITEBYTECODE=1 python3 scripts/ci/test_clamav_guardian_fixtures.py
make ci-infra-kubernetes
```

O primeiro comando renderiza as camadas em árvore descartável. O segundo
valida os renders ativos e retorna falha de contrato no baseline atual.
`test_dev` e `test_prod` exercitam idade, protocolo e recursos operacionais.
O gate também detecta que o executável exige aprovação sintética isolada para
iniciar. O teste de slots preserva os seletores e a camada compartilhada. A política
do banco e a segurança de transporte exigem verificação operacional separada.

## Rodada 2 — Transporte autenticado e liberação operacional

O [ADR-0006](../adr/0006-clamav-guardian-trust.md) define o threat model e a
proposta de autoridade de persistência. O worker já exige TLS 1.3 mútuo para
usar o Guardian. O listener autenticado é exercitado com ClamAV real no
harness isolado. O executável da candidata conserva a admissão restrita ao
modo sintético isolado e a saída HTTP desse modo aceita somente bind literal
de loopback. Remover a flag sem ligar o listener autenticado também reprova o
gate.

### Identidade e referências para GitOps

| Item            | nchat-dev                                                  | Produção                                                                                  | Dono e prova                                                                                                                                            |
| --------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker          | Um mount somente leitura no workload que consome scans     | Mesmo contrato nos dois slots, sem montar chave no API/preview quando separados           | Plataforma entrega o diretório em `FILE_MALWARE_GUARDIAN_TLS_DIR` e o SAN DNS exato em `FILE_MALWARE_GUARDIAN_TLS_PEER_DNS`                             |
| Guardian        | TLS do server, CA de cliente e SAN DNS esperado do worker  | Um Guardian compartilhado, com isolamento do dev                                          | Plataforma valida identidade em ambas as pontas, com probes compatíveis. A sonda de kubelet não apresenta certificado de cliente                        |
| Secret e bundle | Certificado e chave somente no Pod do papel correspondente | Identidades e bundles do ambiente produtivo. Rotação coordenada dos slots                 | Plataforma fornece referências aprovadas para `tls.crt`, `tls.key` e `ca.crt`. Projetar o volume sem `subPath` e reiniciar Pods após alteração          |
| SA e rede       | SA dedicada, sem token ou acesso à API                     | Mesmo isolamento na camada compartilhada                                                  | Plataforma confirma regras efetivas do CNI e remove origens não autorizadas                                                                             |
| Autoridade SQL  | Role dedicada após a preparação aprovada                   | Alteração aditiva, seguida de retirada dos grants antigos após drenagem de ambos os slots | AppSec e DBA aprovam verificador, hash autoritativo, recibo, revogação e rollback                                                                       |
| Imagem          | Helper e engine por digest verificado                      | Mesmo artefato qualificado e arquitetura confirmada                                       | Release Engineering aprova e publica com [workflow manual](../../.github/workflows/publish-clamav-signatures.yml) e produz evidência de pull por digest |

O helper de publicação usa `linux/amd64`, UID/GID `100:101` e executa
`--mode=install` com rede desativada e rootfs somente leitura. O workflow
é acionado manualmente no `develop` do repositório oficial, fora do
inventário de imagens da aplicação. A tag do SHA nomeia a publicação e o
consumidor usa o digest retornado e verificado por pull do registry.
Confirmar permissões do pacote e arquitetura dos nós antes de consumir.
Validar localmente com `bash scripts/testing/build-clamav-signatures-local.sh <tag-local>`.
[Publicação e uso de digest pelo Docker](https://docs.docker.com/reference/cli/docker/image/pull/)

Após migrações e após o hook de grants, o DBA deve comparar o resultado desta
consulta ao inventário de autoridade aprovado. A role compartilhada deve
perder autoridade para aprovação quando a nova geração de writers assumir.
O ensaio em PostgreSQL 16 e 17 ainda mostra `EXECUTE` para `nchat_app` nas
duas funções. A consulta não altera o estado.

```sql
SELECT p.proname, has_function_privilege('nchat_app', p.oid, 'EXECUTE') AS shared_execute
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'files' AND p.proname IN ('persist_proven_scan', 'persist_scan_v2');
```

### Decisões antes de promover

- **AppSec e DBA** aprovam o recibo e a origem autoritativa do hash, provisionam
  a autoridade segregada e demonstram que serviço não autorizado e worker com
  evidência incompatível não conseguem avançar para `clean`.
- **Plataforma** aprova o emissor, os SANs e trust anchors, o prazo de renovação,
  a revogação, a sonda autenticada e a capacidade de reiniciar os dois lados
  sem downgrade. Testa certificado expirado, CA removida, rotação e CNI.
- **Release Engineering** comprova publicação por digest e origem do helper,
  compatibilidade de arquitetura e revisão do engine. Digest local serve
  apenas para evidência do build local.
- **Plataforma e Segurança** assinam a idade e a referência a materializar tanto
  na configuração quanto no PostgreSQL. Comparam a configuração real dos
  processos, do banco e a geração ativa antes de admitir uploads de teste.
- **Infraestrutura e Rede** homologam a montagem, locks, crash e retenção do
  PVC, mirror HTTPS privado, resolução DNS, firewall, egress e orçamento.
  O mesmo PV RWO só pode ser adotado após evidência com os dois Pods.
- **SRE e Release Engineering** preparam a plataforma no GitOps, verificam
  geração, readiness e eficácia, drenam writers antigos e ativam a política
  e os consumidores em ordem coordenada. Em produção monitoram ambos os
  slots e preservam o seletor estável. O rollback precisa de binário com
  Guardian autenticado e autorização compatível, inclusive no slot sem tráfego.

### Reproduzir a evidência local da rodada 2

```bash
go test -v ./services/file-service/internal/{app,guardiantls,guardiantest,signatureguard}
bash scripts/testing/clamav-signatures-isolated.sh
bash scripts/testing/clamav-efficacy-isolated.sh
bash scripts/testing/scan-queue-postgres.sh
make ci-infra-kubernetes
```

Os runners de integração usam contêineres locais e credenciais de teste.
A suíte de eficácia verifica bytes e SHA-256 do benigno, rejeição de EICAR
e bloqueio de download, Range e preview em PostgreSQL 16 e 17 com transporte
autenticado. O gate Kubernetes continua a reprovar os overlays ativos até
haver identidade, startup operacional, política e dependências da candidata.

## Rodada 3 — Registro histórico da prova HMAC

Esta seção registra o desenho descartável da rodada 3. Para preparar ambientes,
use as instruções atuais de verificação Ed25519 da rodada 4.

A rodada não modifica overlays ativos. A migration `files/000023` inicia em
modo preparatório. Executar os itens abaixo somente com aprovação de plataforma,
banco, segurança e release engineering.

1. Banco provisiona grupos NOLOGIN `nchat_file_ingest` e `nchat_scan_worker`.
   Os logins da API e do scanner são distintos. A ingestão pode herdar o acesso
   sob `nchat_app`; o scanner não deve herdar acesso de ingestão nem a role
   compartilhada. O scanner precisa apenas de conexão ao banco e dos grants
   da migration para claims, retries, métricas da fila e veredito. Confirmar
   memberships diretos e transitivos, logins reais, `PUBLIC`, ownership e
   ACLs depois de `grant-runtime.sql`.
2. Segurança provisiona chave aleatória de 32 bytes de uso exclusivo para
   recibos. O Guardian recebe a referência de Secret via
   `CLAMAV_RECEIPT_KEY_DIR` no arquivo `key`, e o owner cadastra a mesma chave em
   `files.scan_receipt_keys` por operação autenticada e parametrizada sem
   registrar valores em logs. `CLAMAV_RECEIPT_KID` identifica a chave.
   `CLAMAV_RECEIPT_EPOCH` corresponde à época em
   `files.scan_receipt_policy`. A chave do recibo possui ciclo independente
   do certificado mTLS. O worker, a API e os demais workloads não recebem a
   chave, incluindo via backups, dumps, Secrets comuns ou logs de auditoria.
   O gate de migrations rejeita hoje o armazenamento da chave HMAC no banco.
   Antes de liberar essa arquitetura, resolver a custódia com a equipe de
   Segurança e Banco ou adotar verificação assimétrica em autoridade isolada.
   A coluna e o gate mantêm a restrição visível e a release permanece bloqueada.
3. Plataforma aprova a origem e o procedimento de cadastro das gerações
   verificadas pelo updater em `files.scan_receipt_generations`. Os campos
   vêm do manifest verificado, antes de admitir scans naquela geração.
   O worker não recebe permissão de cadastro. Qualificar relógios, janela
   de 30 segundos dos recibos e sincronização da política de frescor com B.
4. Storage impõe criação do original pela ingestão e acesso de leitura pelo
   scanner. Testar que credenciais e rota de rede efetivas do scanner não
   conseguem sobrescrever ou recriar a chave, mesmo com acesso às chaves
   NCF1 para decriptação. A validação do digest no banco protege o veredito
   contra scan de outro conteúdo. Proteger o original contra mutação após
   a aprovação é uma garantia adicional do storage, ainda pendente.
5. Drenar writers antigos nos dois slots e pausar uploads durante a janela de
   ativação. Distribuir `DATABASE_URL` por processo e configurar
   `FILE_MALWARE_SCAN_RECEIPTS_REQUIRED=true` para API e scanner compatíveis.
   A política de recibos desabilitada recusa a nova finalização de ingestão;
   prever janela fail-closed até a ativação. Banco autoriza o cutover com
   `files.enable_scan_receipts` e referência aprovada, após verificar
   políticas B/C e chaves e gerações válidas. Homologar a retomada de upload e
   verificar a revogação por login após o hook geral de grants.
6. Executar upload, download byte a byte, EICAR, replay, troca de objeto e
   falha do Guardian. Confirmar o resultado com o banco e só depois com a
   publicação observada. Anexos em quarentena anteriores à ativação que
   não possuem seal permanecem bloqueados. Definir reingestão confiável a
   partir do original antes de readmiti-los. A migration não cria proof ou
   seal retroativos para anexos previamente aprovados.
7. Para rotação, cadastrar novo `kid` e validade, reiniciar o Guardian com a
   nova chave, confirmar aceitação com a chave nova e retirar a anterior após
   drenar as tentativas. Na revogação emergencial, retirar a chave comprometida
   do registro imediatamente e aguardar configuração nova em fail-closed.
   Monitorar geração recusada, erro de proofs, clock e backlog.

Antes da ativação, o DOWN de `000023` é permitido. Depois, manter policy,
grants e estrutura do banco e voltar apenas para artefatos compatíveis com a
mesma política de recibos. DNS e Service estáveis não tornam um binário anterior
compatível. Se faltar artefato, manter quarentena e reparar para frente.

Validação local descartável com PostgreSQL 16/17 e imagens fixadas por digest.

```bash
bash scripts/testing/scan-queue-postgres.sh --receipts
bash scripts/testing/clamav-efficacy-isolated.sh --receipts
make ci-infra-kubernetes
```

## Rodada 4 — Verificador Ed25519 e storage autenticado

A migration preparatória `files/000023` continua fora dos ambientes ativos.
Ela registra somente chaves públicas. Recibos HS256 da prova da rodada 3
expiram em laboratório e são recusados pela candidata. Se uma instalação
descartável chegou a aplicar aquela revisão de `000023`, recrie a fixture
isolada. Uma divergência de checksum em qualquer outro ambiente exige análise
do owner. O roteiro de rollout parte da versão anterior a `000023`.

1. Provisionar logins distintos para API, scanner e verificador. Associá-los
   às roles `nchat_file_ingest`, `nchat_scan_worker` e
   `nchat_scan_verifier`. O verificador só precisa de `DATABASE_URL`,
   identidade mTLS do verificador e `FILE_BOOT_MODE=receipt-verifier`.
   Montar `FILE_MALWARE_RECEIPT_VERIFIER_TLS_DIR` e configurar
   `FILE_MALWARE_RECEIPT_VERIFIER_TLS_PEER_DNS` com o SAN exato do scanner.
   No scanner, o peer é o SAN do verificador e o destino interno vem de
   `FILE_MALWARE_RECEIPT_VERIFIER_ADDRESS`. Usar identidades próprias em
   ambas as pontas. Nenhum outro processo recebe o login do verificador.
2. O Guardian recebe a semente Ed25519 de 32 bytes como `key` no mount
   `CLAMAV_RECEIPT_KEY_DIR`, além de `CLAMAV_RECEIPT_KID` e
   `CLAMAV_RECEIPT_EPOCH`. Banco registra a chave pública correspondente
   com janela de validade em `files.scan_receipt_keys`. Na rotação,
   cadastrar novo `kid`, validar recepção com o novo par, drenar tentativas
   antigas e revogar a chave anterior. O registro revogado permanece reservado.
   O Guardian continua usando as identidades mTLS e a política de frescor
   próprias do endpoint de scan.
3. Homologar o Filer 4.29 com domínios distintos `jwt.filer_signing` e
   `jwt.filer_signing.read` sobre HTTPS. A aplicação lê `read.key` e,
   apenas nos processos escritores, `write.key` de
   `SEAWEEDFS_FILER_AUTH_DIR`. O scanner obrigatório usa somente `read.key`.
   Ingestão e geração de previews precisam de escrita. Cleanup legítimo
   também precisa da autoridade de escrita do Filer, pois o JWT nativo
   agrupa gravação e exclusão. Enforce a segmentação de rotas para Filer
   HTTPS e bloqueie acesso do scanner a admin, master, volumes e gRPC.
   Testar POST, PUT e DELETE a partir da identidade real do Pod antes do
   cutover. Não há promoção de storage nos overlays através deste delta.
4. Orçar até quatro snapshots cifrados por processo, cada um limitado ao
   tamanho máximo de upload mais o overhead NCF1. O arquivo temporário é
   removido do namespace assim que aberto e fechado no fim da entrega.
   Qualificar espaço efêmero, latência de leitura integral em Range,
   concorrência de previews e cenários de storage indisponível. Se faltar
   orçamento ou selo, a aplicação recusa a entrega.
5. Drenar writers e downloads dos binários anteriores nos dois slots.
   Aplicar a migration preparatória, validar identidades e Filer, instalar as
   gerações aprovadas e confirmar eficácia em quarentena. Ativar a política
   com `files.enable_scan_receipts` e iniciar API e scanner compatíveis com
   `FILE_MALWARE_SCAN_RECEIPTS_REQUIRED=true`. Anexos legados sem digest
   permanecem indisponíveis após ativação até reingestão sob a autoridade de
   ingestão. Após ativação, usar apenas rollback de aplicação compatível com
   Ed25519, SQL restrito e verificação integral de entrega.

A qualificação local do Filer usa contêiner sem rede externa, HTTP loopback e
credenciais descartáveis. O teste não representa HTTPS, credenciais montadas,
políticas de rede ou permissões efetivas nos clusters. O teste de eficácia usa
Guardian mTLS, ClamAV e PostgreSQL reais com storage fixture. O handoff deve
comprovar as duas cadeias juntas no ambiente GitOps.

```bash
bash scripts/testing/receipt-custody-gate.sh
bash scripts/testing/scan-queue-postgres.sh --receipts
bash scripts/testing/clamav-efficacy-isolated.sh --receipts
bash scripts/testing/seaweed-filer-isolated.sh
make ci-infra-migrations
```

## Rodada 5 — Handoff para a equipe GitOps

A candidata completa foi renderizada em cópias descartáveis dos manifests de
`nchat-dev` e `nchat-prod`. A promoção depende das aprovações abaixo.
Os recursos de aplicação ativos continuam oferecendo `clamav:3310` TCP e o
Filer atual usa HTTP. A pipeline de release troca imagens dos slots. A equipe
de plataforma aplica os recursos compartilhados e stateful pelo GitOps
efetivo antes da próxima release de anexos.

### Inventário e unidades de implantação

Os caminhos abaixo partem de
[`infra/k8s/candidates`](../../infra/k8s/candidates). Os recursos devem ficar
no namespace de cada ambiente. O teste de fixtures mostra como compor as
mesmas unidades do GitOps em ambos os ambientes.

| Origem                                                                                               | Recursos                                                                                                                | nchat-dev               | k3s-prod            | Dependência                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------- | ------------------------------------------------------------------------------------------------------ |
| `clamav-signatures/consumer-patch.yaml.in`, `service-patch.yaml.in`                                  | Deployment e Service `clamav`                                                                                           | Aplicação               | Shared              | Helper e engine, PVC, geração, mTLS e chave Ed25519                                                    |
| `clamav-signatures/updater.yaml.in`, `storage.yaml.in`, `network-policy.yaml.in`                     | CronJob `clamav-signature-updater`, PVC `clamav-signatures`, SAs `clamav-consumer` e `clamav-updater`, isolamento e DNS | Aplicação               | Shared              | Classe RWX, mirror privado e rota TCP 443                                                              |
| `clamav-signatures/receipt-verifier.yaml.in`                                                         | Deployment, ClusterIP `receipt-verifier`, SA `nchat-receipt-verifier`, políticas de scanner/DNS/PostgreSQL              | Aplicação               | Shared              | Imagem por digest, credencial SQL dedicada, mTLS e migration                                           |
| `clamav-capacity-isolation/file-workers*.yaml` e `clamav-signatures/{scanner,preview}-patch.yaml.in` | Deployments `file-scan-worker`, `file-preview-worker`, SAs sem token e políticas de acesso                              | Aplicação               | Shared              | Credenciais por workload, Filer autenticado, PostgreSQL, Valkey e conversor de documentos para preview |
| `clamav-signatures/ingest-patch.yaml.in`                                                             | Patch Deployment `file-service` em modo `api`                                                                           | Aplicação               | Ambos os slots      | Selo NCF1 obrigatório, credenciais e capacidade de entrega                                             |
| `clamav-signatures/filer-patch.yaml.in`                                                              | Patch StatefulSet `seaweedfs`                                                                                           | `nchat-dev-server/data` | `k3s-prod/stateful` | TLS, domínios JWT e plano de transição de todos os consumidores                                        |
| `clamav-signatures/rollout-policy-patch.yaml.in`                                                     | ConfigMap `nchat-config` com referência de aprovação                                                                    | Aplicação               | Shared              | Política com mesma idade em SQL e nos Pods                                                             |
| `migrations/files/000023_scan_receipt_authority.up.sql`                                              | Custódia pública, grants, prontidão e aprovação fenced                                                                  | Job de migrations       | Unidade migrations  | Migrator existente e logins provisionados                                                              |

A composição reaponta `nchat-allow-file-clamav-egress` e
`nchat-allow-clamav` de `file` para `file-scan-worker`. O scanner fica fora
dos slots junto com Guardian, updater e verificador. Mantenha os selectors das
APIs estáveis. O verificador é parte da plataforma e evolui junto com scanner,
formato do recibo, chave/epoch e migration. No dev, a transformação de imagem
do Kustomize também alcança os workloads compartilhados de file-service.
Configure `images[].digest` para essa referência e valide o render produzido
pelo deploy. Em produção, valide o digest da plataforma em `shared` e o
digest de API de cada slot. O deploy dos slots não pode reverter os workers.

### Configuração e credenciais

| Configuração                                                                                 | Consumidor                 | Fonte e consequência da ausência                                                                                          |
| -------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `FILE_MALWARE_SIGNATURE_MAX_AGE_SECONDS` e anotação `nchat.nicrepository.io/policy-approval` | Guardian, updater, scanner | Registro de segurança aprovado e `files.signature_policy.max_age_seconds`. A ausência bloqueia startup ou verificação     |
| `CLAMAV_RECEIPT_KID`, `CLAMAV_RECEIPT_EPOCH`                                                 | Guardian                   | Chave pública vigente em `files.scan_receipt_keys` e epoch em `files.scan_receipt_policy`. Divergência bloqueia aprovação |
| `FILE_MALWARE_SCAN_REQUIRED=true`, `FILE_MALWARE_SCAN_RECEIPTS_REQUIRED=true`                | API e scanner              | ConfigMap e patch de boot. Scanner usa `clamav:3310` mTLS e `receipt-verifier:8083` mTLS                                  |
| `nchat-clamav-mirror-trust`, chave `ca.crt`                                                  | FreshClam                  | Bundle do emissor aprovado do mirror. É montado em `/mirror-trust/ca.crt` e usado por FreshClam                           |
| `nchat-filer-trust`, chave `ca.crt`                                                          | API, scanner e preview     | Bundle do emissor do Filer. API/preview também podem precisar de raízes públicas para suas conexões existentes            |
| `SEAWEEDFS_FILER_URL`                                                                        | API, scanner e preview     | `https://seaweedfs.nchat-dev.svc:8888` no dev e `https://seaweedfs-filer.nchat-prod.svc:8888` em produção                 |

Use [Sealed Secrets em escopo strict](sealed-secrets-rotation.md), por namespace
e nome, e a CA de workload aprovada pela equipe de plataforma. Cada Secret TLS
contém somente os itens `ca.crt`, `tls.crt` e `tls.key` referenciados no
manifesto. O servidor tem EKU ServerAuth e o cliente ClientAuth. O SAN é DNS
exato, sem wildcard. `NAMESPACE` representa `nchat-dev` ou `nchat-prod`.
A CA interna só aceita nomes sob `nic-labs.com` (name constraints críticas).
Por isso os SANs usam `NAMESPACE.k3s.nic-labs.com`, e o cliente disca o
Service interno verificando esse nome configurado.

| Secret                                                                                         | Responsável        | Consumidor e finalidade                                                                             |
| ---------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| `nchat-guardian-server-tls`                                                                    | Plataforma/PKI     | Guardian, SAN `guardian.NAMESPACE.k3s.nic-labs.com`                                                 |
| `nchat-guardian-scanner-tls`                                                                   | Plataforma/PKI     | Scanner, SAN `scan-guardian.NAMESPACE.k3s.nic-labs.com`                                             |
| `nchat-verifier-server-tls`                                                                    | Plataforma/PKI     | Verificador, SAN `receipt-verifier.NAMESPACE.k3s.nic-labs.com`                                      |
| `nchat-verifier-scanner-tls`                                                                   | Plataforma/PKI     | Scanner, SAN `scan-verifier.NAMESPACE.k3s.nic-labs.com`                                             |
| `nchat-guardian-receipt-signer`                                                                | Segurança          | Apenas Guardian. Semente Ed25519 no item `key`                                                      |
| `nchat-file-db-ingest`                                                                         | DBA                | API. Login membro de `nchat_file_ingest` com acesso de aplicação e escrita do selo                  |
| `nchat-file-db-scanner`                                                                        | DBA                | Scanner. Login membro de `nchat_scan_worker` para claim, lease e retry                              |
| `nchat-file-db-verifier`                                                                       | DBA                | Verificador. Login membro de `nchat_scan_verifier` para chave pública, prontidão e aprovação fenced |
| `nchat-file-db-preview`                                                                        | DBA                | Preview. Login operacional próprio, sem autoridade de selo, claim de scan ou aprovação              |
| `nchat-filer-read`                                                                             | Plataforma/storage | `read.key` para API, preview e scanner. Autoriza leitura                                            |
| `nchat-filer-write`                                                                            | Plataforma/storage | `write.key` para API e preview. Autoriza escrita e exclusão                                         |
| `nchat-seaweed-filer-security`                                                                 | Plataforma/storage | Apenas StatefulSet. `security.toml` com `jwt.filer_signing` e `jwt.filer_signing.read` distintos    |
| `nchat-seaweed-filer-tls`                                                                      | Plataforma/PKI     | Apenas StatefulSet. Certificado com SAN do respectivo Service e chave TLS                           |
| `nchat-file-encryption`, chaves de autenticação/Valkey, credencial de migrations e `ghcr-pull` | Owners existentes  | Referências individuais de NCF1, autenticação, eventos, migrator e pull de imagens                  |

O Cleanup roda no processo da API e usa sua credencial de escrita. O Filer
nativo agrupa escrita e exclusão na mesma autoridade JWT. A autoridade do
scanner é exclusivamente de leitura. O JWT nativo tem escopo de leitura
do Filer, sem ACL de tenant. A autorização por anexo permanece na aplicação
e no PostgreSQL, e os objetos persistidos estão cifrados em NCF1. Antes do rollout, confirmar que a
credencial do preview tem acesso às operações de preview e nenhum grant de
aprovação. Configurar `[https.filer]` em `security.toml` com
`cert = "/filer-tls/tls.crt"` e `key = "/filer-tls/tls.key"`. A opção
`disable_tls_verify_client_cert = true` configura TLS com autenticação do
servidor, com os dois JWTs do Filer fazendo a autorização do cliente. A
prontidão da StatefulSet mede o listener TCP. O Ping autenticado do file-service
mede disponibilidade da leitura. Confirmar esses dois níveis após a troca.

Documentar emissão, validade, renovação e revogação da CA e certs em ambos os
clusters. Durante rotação de CA, distribuir as raízes candidatas antes da
mudança, verificar a nova cadeia, retirar a antiga e reiniciar consumidores
quando necessário. Rotacionar logins com segregação verificada, drenar conexões
anteriores e revogar o login substituído. A aplicação carrega chaves JWT do
Filer no startup. Negocie uma janela controlada para troca do emissor e restart
dos consumidores, verifique leitura/escrita por identidade e remova credenciais
antigas. Rotacione Ed25519 conforme a seção da rodada 4. Revogar um `kid` no
banco impede aprovar novos recibos daquela chave inclusive durante a drenagem.

### Imagem, PVC, rede e capacidade

| Dependência                       | Evidência necessária antes de ativar                                                                                                                                                                                                                     | Responsável         |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Helper `clamav-signatures`        | [Workflow manual](../../.github/workflows/publish-clamav-signatures.yml), pull autenticado por digest, arquitetura do nó e [verificação do executável](../../scripts/testing/verify-clamav-helper-image.sh). O build local é uma evidência de compilação | Release Engineering |
| Imagem file-service de plataforma | Build e publicação por digest da mesma revisão para scanner, preview e verificador. Validar `/service` non-root e comandos de sonda                                                                                                                      | Release Engineering |
| Imagens ClamAV e SeaweedFS        | Engine `sha256:d97f5ef70fbe9f1f8e5490278082067f16f5824eca2eb4176f4df3748a45a4c2` e Filer 4.29 `sha256:d47c7ee99fcb951351d7194915f4e3a5ea604a8e8871183d713907dec4fb9bf5`. Confirmar pull e alvo no nó                                                     | Plataforma          |
| Assinaturas                       | PVC 8 GiB, filesystem RWX, modo e StorageClass homologados, UID/GID 100:101, leitura da geração e escrita do ACK. Validar lock, rename/fsync, recuperação e pruning com dois Pods                                                                        | Storage/CSI         |
| Mirror e política                 | Mirror HTTPS privado com CVDs completos, endereço estável autorizado no firewall, CA, DNS e política de frescor versionada. O CronJob da candidata roda a cada duas horas                                                                                | Redes e Segurança   |
| CNI                               | Fluxos positivos e negativos a partir das identidades dos Pods, abrangendo IPs de Pods e Services, portas declaradas e vias alternativas                                                                                                                 | Redes/Plataforma    |
| Quota e disco                     | Requests, limits e pico de ambos os slots mais surge, APIs, preview, verifier, jobs, dados e logs. Validar PVC, pressão de disco, disco cheio, latência e fila                                                                                           | SRE                 |

No render, o scanner chega ao Guardian em TCP 3310 (HTTPS mTLS), ao
verificador em TCP 8083 (HTTPS mTLS), a PostgreSQL 5432, Valkey 6379, Filer
HTTPS 8888 e DNS. O verificador recebe apenas do scanner e alcança PostgreSQL
e DNS. O Guardian recebe apenas do scanner e não tem egress. O updater tem
ingress negado e egress limitado a DNS e ao IP único autorizado do mirror em
TCP 443. A entrega usa HTTPS com validação do SAN e JWT. Verifique a negação de
acesso do scanner ao master 9333, volume 8080, gRPC do Filer/master/volume e
interfaces administrativas, inclusive por IP de Pod. O Filer conserva acesso
ao próprio volume. Os manifests não comprovam execução efetiva pelo CNI.

Com upload máximo de 512 MiB, um snapshot NCF1 pode atingir 537.002.012 bytes.
O código limita quatro snapshots simultâneos por processo, chegando a
2.148.008.048 bytes por Pod. Some a spool de áudio, logs e outros temporários.
O limite de 2 GiB fica abaixo desse piso. Em produção, quatro réplicas de API
somadas a um preview ultrapassam 10 GiB antes de qualquer surge. A quota atual
de `requests.ephemeral-storage: 8Gi` bloqueia o plano nessa topologia. A equipe
de plataforma deve comprovar capacidade no nó e ajustar o orçamento em GitOps.
O contrato valida o piso por container e `emptyDir` e a soma de requests
da API e do preview contra a quota. O pico com os demais Pods e surge
depende de homologação. Preserve timeout de scan de 300 s, lease de 330 s,
limite do engine de 420 s e `MaxThreads=4`. Mantenha a concorrência do scanner
em 1 até aprovação da capacidade.

### Sequência de promoção e verificação

1. Ler renders, registrar digests e snapshots de grants, confirmar quem
   provisiona e rotaciona CAs, chaves, logins e JWTs. Homologar storage e
   capacidade nos dois ambientes. Validar usuários e identidades efetivas com
   o DBA, incluindo reaplicação de `grant-runtime.sql`.
2. Preparar Filer e rede. Drenar clientes plaintext antes da troca do
   StatefulSet e dos consumidores, com janela de indisponibilidade de anexos.
   Aplicar a migration preparatória e registrar políticas, chave pública e
   gerações autorizadas. O updater publica no PVC e não possui acesso SQL.
   O registro de cada geração é automático: o CronJob
   `clamav-signature-registrar` verifica uma cópia imutável dos CVDs e a
   registra por `files.register_signature_generation` (migration 000025)
   antes de o updater ativá-la. Ative o registrador antes de retirar o
   `suspend` do updater. Sem registro, o updater mantém a geração N. Veja a
   seção "Operação 2".
3. Implantar primeiro a camada stateful e a plataforma. Subir Guardian com
   uma réplica e modo `serve`, verificador e updater após as aprovações.
   Registrar os pares de SAN, a prontidão autenticada e a identidade SQL.
   As sondas exec consultam apenas `127.0.0.1:3311` no Guardian e
   `127.0.0.1:8084` no verificador. A readiness do verificador depende das
   políticas ativas, da chave vigente e de geração autorizada e fresca.
4. Drenar scanner e APIs anteriores nos dois slots antes de ativar recibos.
   Ativar B/C e `files.enable_scan_receipts` sob autoridade de migrations.
   Confirmar que `nchat_app` perdeu a aprovação e que somente o verificador
   retém execução final. Iniciar apenas API, preview e scanner compatíveis.
   Validar o slot candidato com os mesmos contratos antes de solicitar a
   troca de selector pelo fluxo normal de produção.
5. Validar em dev e repetir os gates operacionais de produção com anexos
   descartáveis autorizados. Registrar benigno de `pending_scan` a `clean`,
   SHA-256 dos bytes entregues, Range, EICAR rejeitado sem entrega,
   assinatura vencida, falha de identidade, replay e substituição pós-scan.
   Medir p95/p99 de entrega e Range, RSS, uso de disco, evicções, idade das
   gerações, lag da fila, retries, leases e falhas de verificação. Aborte a
   promoção se qualquer teste falhar ou a capacidade ficar inconclusiva.

Consultas read-only de inventário, a executar por operadores autorizados
com contextos verificados e sem imprimir material de Secrets:

```bash
kubectl --context "${STAGING_CONTEXT}" -n nchat-dev get deploy,sts,svc,cronjob,pvc,netpol,resourcequota
kubectl --context "${PROD_CONTEXT}" -n nchat-prod get deploy,sts,svc,cronjob,pvc,netpol,resourcequota
kubectl --context "${PROD_CONTEXT}" -n nchat-prod get endpointslice -l kubernetes.io/service-name=receipt-verifier
kubectl --context "${PROD_CONTEXT}" -n nchat-prod get events --sort-by=.lastTimestamp
```

Após ativar, o último rollback permitido usa imagens e configuração
compatíveis com HTTPS/mTLS, Ed25519, grants restritos e selo NCF1. A reversão
a clamd TCP, HS256 ou entrega sem selo fica fora do contrato. Se não houver
versão compatível, mantenha quarentena e suspenda a promoção. Anexos antigos
sem digest ou com prova antiga ficam indisponíveis até reingestão autorizada.
Não gere digest novo a partir de um objeto histórico sem verificar sua origem.

```bash
make ci-infra-kubernetes
make ci-infra-migrations
make prod-blue-green-check
bash scripts/testing/scan-queue-postgres.sh --receipts
bash scripts/testing/clamav-efficacy-isolated.sh --receipts
bash scripts/testing/seaweed-filer-isolated.sh --https
```

A evidência local de eficácia usa Guardian, ClamAV e PostgreSQL reais com
store descartável em memória. O Filer real é exercitado separadamente. Para
liberar produção, entregue evidência da cadeia completa no ambiente
homologado, juntamente com os digests, validação da PKI, segregação de SQL,
testes CNI/CSI e capacidade aprovada.

## Fechamento — Preparação do GitOps a partir dos overlays efetivos

A ferramenta `scripts/ci/guardian_rollout.py` usa a mesma composição que passa
pelas mutações do gate. Ela materializa uma cópia revisável de `infra/k8s`
com os overlays efetivos de aplicação, stateful e, em produção, os dois slots.
O checkout de origem e os clusters permanecem intactos durante o preparo.

Prepare um perfil JSON externo **por ambiente**, sob aprovação dos donos de
plataforma, segurança e release. Use strings para os campos abaixo. As
identidades DNS e as referências dos Secrets vêm dos próprios manifests.

| Campos do perfil                                                                                                                                 | Fonte de aprovação                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SOURCE_SHA`, `HELPER_IMAGE`, `FILE_IMAGE`                                                                                                       | Commit revisado e índice OCI publicado pelo fluxo de publicação da #1244. Usar referências GHCR completas por digest                  |
| `STORAGE_CLASS`                                                                                                                                  | Classe RWX qualificada. A existência de `local-path` RWO em nó único não comprova esse contrato                                       |
| `APPROVAL`, `MAX_AGE`, `MIRROR`, `MIRROR_CIDR`                                                                                                   | Registro da política de assinaturas, idade em segundos e destino HTTPS controlado. Usar IP único `/32` ou `/128` autorizado pela rede |
| `RECEIPT_KID`, `RECEIPT_EPOCH`                                                                                                                   | Chave pública e política que o DBA registrará. Nenhuma chave privada no perfil                                                        |
| `SNAPSHOT_TMP`, `SNAPSHOT_DISK_REQUESTS`, `SNAPSHOT_DISK_LIMITS`, `EPHEMERAL_QUOTA`                                                              | Orçamento de armazenamento aprovado pelo SRE. Enviar valores em `Mi` ou `Gi`                                                          |
| `VERIFIER_CPU_REQUEST`, `VERIFIER_CPU_LIMIT`, `VERIFIER_MEMORY_REQUEST`, `VERIFIER_MEMORY_LIMIT`, `VERIFIER_DISK_REQUEST`, `VERIFIER_DISK_LIMIT` | Orçamento medido do verificador. CPU aceita millicores inteiros. Memória e disco usam `Mi` ou `Gi`                                    |

```bash
python3 scripts/ci/guardian_rollout.py \
  --environment nchat-dev --profile "$DEV_GUARDIAN_PROFILE" \
  --dev-topology "$NCHAT_DEV_TOPOLOGY_FILE" --output "$DEV_PREPARED_TREE"
python3 scripts/ci/guardian_rollout.py \
  --environment nchat-prod --profile "$PROD_GUARDIAN_PROFILE" \
  --output "$PROD_PREPARED_TREE"
```

O caminho de saída precisa ser novo. O preparador autentica a consulta via
credencial de leitura do registry do operador, verifica por digest o índice OCI,
o build Linux amd64 e a revisão marcada pelo publisher; só então executa o
contrato Kubernetes. Consulte a arquitetura real do nó antes da implantação.
A referência a um Secret e a aceitação de um perfil comprovam apenas o contrato
do render. A equipe de plataforma deve apresentar existência, ownership e os
testes operacionais de cada dependência.

Incorpore apenas o delta revisado ao GitOps. A raiz `shared` de produção
continua contendo o valor **blue de bootstrap** dos Services estáveis.
Preserve o selector observado em produção no mecanismo de sincronização e
verifique que o diff de implantação não muda tráfego. O procedimento normal
de bootstrap é exclusivo de um cluster novo. Continue usando o release
manifest verificado para os outros serviços dos slots.

### Gates adicionais antes de efetivar a configuração

- Rode a auditoria SQL em quatro conexões diretas distintas, após ativar as
  políticas no ambiente descartável e, posteriormente, na janela operacional
  aprovada. Em cada conexão execute
  `psql -X -v workload=<ingest|scanner|verifier|preview> -f scripts/db/verify-file-receipt-runtime.sql`.
  Repita após reaplicar o hook de grants. Registre apenas a role, as asserções
  e o exit code.
- Provisione TLS no PostgreSQL e publique a CA pública em
  `nchat-receipt-postgres-trust`, item `ca.crt`. O login de cada workload
  deve usar um hostname coberto pelo SAN do servidor, como
  `postgres.NAMESPACE.svc`. Ingestão, scanner, preview protegido e verificador
  recusam TCP sem validação completa do servidor, inclusive fallback. Confirme
  `pg_stat_ssl.ssl`, o hostname e as quatro roles nas conexões efetivas.
- Recalcule o espaço para o pico da release. O gate soma todos os Pods de
  snapshots em regime e a maior reserva de surge de um desses Deployments.
  Como exemplo de dimensionamento, requests de 2304 MiB em quatro APIs e um
  preview custam 11,25 GiB em regime e 13,5 GiB com um surge de API. Ainda
  faltam Guardian, scanner, updater, verificador, outros serviços e margem de
  kubelet. O orçamento final depende de quota, alocável e consumo reais.
- Valide as imagens de engine e Filer no registro com o Trivy em
  HIGH/CRITICAL conforme `SECURITY.md`. Uma troca do Filer requer verificar
  leitura/reescrita com dados versionados no PVC e compatibilidade de rollback.
  Preserve a auditoria da versão anterior para que os achados não desapareçam
  apenas por mudar um digest.

### Primeira publicação antes da integração dos overlays

> Substituída na Operação 2 pela sequência em quatro passos da seção
> "Publicação sem dependência circular". O file-service passa a vir só do
> builder único, com labels OCI, provenance e SBOM. O procedimento abaixo fica
> apenas como registro histórico.

O workflow manual de publicação usa `develop` protegido. Na primeira
integração, os digests são pré-requisito da PR. Release Engineering pode
produzi-los a partir de um checkout separado do commit já revisado, com
autorização explícita de publicação e credenciais GHCR próprias. O checkout
deve estar limpo e o host de build deve ser Linux amd64. Reutilize os
helpers de smoke e o mesmo gate de imagem do workflow.

```bash
set -euo pipefail
test "$(git rev-parse HEAD)" = "$SOURCE_SHA"
test -z "$(git status --porcelain --untracked-files=all)"
test "$(go env GOHOSTOS)/$(go env GOHOSTARCH)" = linux/amd64
helper="ghcr.io/nicrepository/nchat/clamav-signatures:guardian-$SOURCE_SHA"
file="ghcr.io/nicrepository/nchat/file-service:guardian-$SOURCE_SHA"
NCHAT_GUARDIAN_SOURCE_SHA="$SOURCE_SHA" bash scripts/testing/build-clamav-signatures-local.sh "$helper"
docker build --platform linux/amd64 --file Dockerfile.service --build-arg SERVICE=file-service \
  --label "org.opencontainers.image.revision=$SOURCE_SHA" \
  --label io.nchat.guardian.protocol=1 --tag "$file" .
bash scripts/testing/verify-file-service-image.sh "$file" linux/amd64
trivy image --scanners vuln --severity HIGH,CRITICAL --exit-code 1 "$helper"
trivy image --scanners vuln --severity HIGH,CRITICAL --exit-code 1 "$file"
# Somente após autorização explícita e acesso ao registry.
docker push "$helper"
docker push "$file"
docker buildx imagetools inspect "$helper"
docker buildx imagetools inspect "$file"
```

Registre os dois digests do registry associados ao SHA revisado. Faça pull
por digest e repita os smokes antes de entregar o perfil. O preparador rejeita
um digest antigo, uma arquitetura incompatível ou a ausência dos rótulos da
publicação Guardian. Guarde a evidência da resolução e dos scans para ambos.

## Operação 2 — Integração com a infraestrutura real

Esta seção consolida, em 01/12/2026, a integração do código com o inventário
real de 30/11. Quando houver conflito com o texto anterior, ela prevalece. Nada
foi aplicado em cluster, banco, GitOps ativo ou registry.

### SeaweedFS 4.55 e recuperação

- **Causa da falha de reabertura:** `weed server` sem `-master.peers=none` não
  usa o fast resume do master único. A cada restart, a eleição Raft espera um
  tempo aleatório entre 10 e 20 s. Com a flag, a 4.29 fica pronta em cerca de
  1,4 s e a 4.55 em cerca de 4,3 s.
- **Overlays:** `nchat-dev-server/data` e `k3s-prod/stateful` usam a 4.55 pelo
  digest do índice, com `-master.peers=none`, readiness `httpGet /healthz` na
  porta `filer` e `terminationGracePeriodSeconds: 60`. O `filer-patch` usa
  `scheme: HTTPS`. A flag e a probe andam juntas: sem a flag, o `/healthz` da
  4.55 fica pronto antes dos dados.
- **Não use o master `/readyz`:** com a flag, ele responde 200 cerca de 4 s
  antes de o Filer servir dados.
- **Aquecimento depois de cada restart da 4.55:** o master recusa novos file
  ids por cerca de 15 s, então as gravações levam cerca de 11 s. As leituras
  ficam disponíveis desde cerca de 4 s. O timeout padrão do cliente (120 s)
  tolera essa janela.
- **Backup e rollback:** backup frio (servidor parado, `tar -cpf` de `/data`
  inteiro) e restore num volume novo, validados nas duas versões. O rollback da
  4.55 é restaurar esse backup na 4.29. O backup diário a quente existente não
  substitui esse passo.
- **Harness:** `scripts/testing/seaweed-filer-isolated.sh --upgrade` cobre
  install, restart, backup, upgrade, restart, restore, rollback, Range,
  SHA-256 e cleanup. `--control` repete o ciclo sem trocar de versão.

### Identidade TLS do Filer

- `SEAWEEDFS_FILER_TLS_SERVER_NAME` é obrigatória no modo protegido, ou seja,
  com `SEAWEEDFS_FILER_AUTH_DIR` definido ou recibos exigidos.
- O cliente disca `SEAWEEDFS_FILER_URL`, o Service, e exige esse nome como SAN
  DNS exato. A única âncora de confiança é `SSL_CERT_FILE`, e o mínimo é
  TLS 1.3.
- Configuração parcial recusa o start.
- Valores: `seaweedfs.nchat-dev.k3s.nic-labs.com` e
  `seaweedfs.nchat-prod.k3s.nic-labs.com`. Em produção, o Filer é discado em
  `https://seaweedfs-filer.nchat-prod.svc:8888`.
- O JWT do Filer protege apenas o HTTP 8888. O gRPC 18888/19333 e o
  master/volume 9333/8080 não têm autenticação. A NetworkPolicy é o controle
  primário, e o contrato recusa qualquer ingress externo ao SeaweedFS fora da 8888.

### Registro automático de gerações (migration 000025)

- **Componentes:**
  - O DBA cria o grupo `nchat_signature_registrar` como NOLOGIN.
  - O migrator executa `SELECT files.apply_signature_registrar_grants();`.
  - O login do registrador não pode pertencer a nenhum outro grupo do NChat.
- **Fluxo:**
  1. O updater publica a geração pendente sem ativá-la.
  2. O CronJob `clamav-signature-registrar`, a cada 5 min, copia os CVDs para
     um diretório privado e verifica a cópia (`sigtool`, engine 1.4.7,
     frescor, `clamscan --official-db-only`).
  3. O registrador chama `files.register_signature_generation` e grava o
     atestado depois do COMMIT.
  4. O updater ativa a geração somente depois do atestado.
- **Sobreposição:** depois que o Guardian confirma a geração N+1, a N vale por
  mais 15 min.
- **Revogação:** `SELECT files.revoke_signature_generation('<id>','<motivo>')`,
  executada só pelo migrator. Uma geração revogada nunca volta a valer.
- **Formatos:** só CVDs completos e assinados. CLD e CDIFF são recusados, e o
  mirror precisa servir CVDs completos.
- **Ordem:** ative o registrador antes de retirar o `suspend` do updater.
- **Down da 000025:** é recusado enquanto existir geração revogada.

### Storage RWO

- O preparador aceita RWO somente com o registro de qualificação
  `nchat.io/clamav-signature-storage-qualification/v1`, que comprova lock,
  visibilidade, rename atômico, fsync, recuperação e permissões com dois Pods
  no mesmo nó.
- O SHA-256 do registro vai no perfil, e todos os consumidores do PVC são
  fixados no nó.
- RWX continua disponível para topologias multinode. `ReadWriteOncePod` é
  sempre recusado.

### Rede e capacidade

- **PostgreSQL:** no dev, `podSelector component=postgres`. Em produção, só
  `ipBlock 192.168.61.10/32` TCP 5432.
- **Homologação de rede:** a matriz runtime está em
  `nchat-1244-coordination/handoff/`, com 129 casos.
- **Snapshots:** 512 MiB de upload equivalem a 537.002.012 B em NCF1. Com 4
  snapshots, mais o spool de MP3 e 5% de margem, o `/tmp` fica em 2204Mi, com
  request de 2234Mi por Pod que guarda snapshots. O `/tmp` de 64Mi da API sobe
  na mesma mudança que ativa os snapshots.
- **Quota recomendada:** produção com `requests.ephemeral-storage: 18Gi` (pico
  de 15,75 GiB) e LimitRange só com `defaultRequest`. Não declare quota de
  limits até os emptyDirs existentes terem `sizeLimit`, porque o pico de limits
  é de 29,78 GiB. No dev, 10Gi.

### Publicação sem dependência circular

1. Revisão candidata X, mergeada em `develop` com os manifests ainda como
   templates.
2. O `CD / Develop` publica `file-service:X` com labels OCI (`revision`,
   `source`, `created`, `io.nchat.guardian.protocol=1`), provenance
   `mode=max`, SBOM, plataforma `linux/amd64` e Trivy. Release Engineering
   despacha `Publish Guardian platform images` com `expected_sha=X`, que
   produz o helper e `guardian-images.json`.
3. Verificar fora do CI com `scripts/testing/verify-published-image.sh`
   (digest, plataforma, attestation, labels e smoke por modo de boot) e rodar
   `guardian_rollout.py`.
4. Promover os digests num commit separado no GitOps. X não muda.

### PostgreSQL e release

- **Versões:** a matriz cobre 16.10, 17.11 e 18.6 (a mesma build da
  produção), com `NCHAT_PG_VERSIONS="16 17 18"`. Ela passou em fencing,
  recibos, rollback preparatório, logins dedicados, TLS 1.3 verify-full e no
  fim a fim com ClamAV real, Guardian e SeaweedFS 4.29/4.55.
- **`scripts/db/migrate.sh`:** registrava como aplicada uma migration que
  falhou e saía com 0. Corrigido, o lock executa o comando com errexit ativo.
  A migration que falha fica marcada `dirty`, e a execução seguinte recusa
  continuar.
- **Atualização de release:** a produção (2026.10.14) precisa de uma
  atualização de release separada da ativação do Guardian. Veja
  [nchat-release-upgrade-1244.md](nchat-release-upgrade-1244.md). A produção
  não pode receber só a 000023.
- **Job de migrations antigo:** não execute o de uma release anterior depois da
  000023, porque ele reabre a autoridade de recibos. Reaplicar o hook atual
  fecha novamente.
