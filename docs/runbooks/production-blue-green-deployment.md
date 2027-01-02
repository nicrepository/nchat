# Runbook — Production Blue & Green deployment

Issue #626. This is the operational procedure for releasing NChat to production.
Every command below exists in the repository and is the one an operator actually
runs; nothing here is illustrative.

Scope note: this runbook describes infrastructure **defined in this repository**.
It does not assert that a production cluster has been provisioned, that DNS
resolves, or that any of it has been launched. The prerequisites section says
what must exist first, and none of it is created by these scripts.

---

## 1. Architecture

```text
nchat-prod                      one namespace, one logical environment
├── shared (deployed once)
│   ├── nchat-config            one ConfigMap, read by both slots
│   ├── ServiceAccounts, quota, LimitRange, NetworkPolicies
│   ├── stable Services         auth-service, chat-service, nchat-web, …
│   ├── Ingress + Traefik middlewares + TLS certificate
│   ├── clamav, upload-guard    shared, never duplicated per slot
│   └── preview Ingresses       blue.preview.<host>, green.preview.<host>
├── blue    ── nine Deployments + nine per-slot Services + eight PDBs
└── green   ── the same, independently deployable

nchat-prod, underneath all of it   applied once, by its own command
└── stateful
    ├── postgres, valkey, seaweedfs   StatefulSets, one each, on retained local PVs
    ├── postgres-bootstrap            creates nchat_migrator and nchat_app
    └── 4 PersistentVolumes           /mnt/hdd-geral/k3s/nchat-prod/*, reclaim Retain

media plane, outside this cluster entirely   not applied, not provisioned here
└── LiveKit on AWS
    ├── shared with nchat-dev         one deployment serves dev, Blue and Green
    ├── media-service → it            HTTPS/443, token signing, readiness probe
    └── browser → it                  WSS/HTTPS direct, never through Traefik
```

Public addresses: <https://nchat.nic-labs.com> and
<https://admin.nchat.nic-labs.com>.

**Blue and Green are release slots, not environments.** They share one database,
one Valkey, one object store, one Keycloak, one ClamAV — and one media plane,
which is external: LiveKit runs on AWS, is shared with nchat-dev, and is not
provisioned by this repository at all. The only
thing that legitimately differs between them is the release image, which
`prod-blue-green-check` asserts.

A stable Service keeps its name and its Ingress backend forever. A release moves
one field:

```yaml
selector:
  app.kubernetes.io/component: chat
  nchat.io/release-slot: blue # → green at cutover
```

That is why Traefik needs no reconfiguration per release and why rollback is a
selector write rather than a redeploy.

---

## 2. Shared dependencies

| Dependency                 | Shared | Notes                                                                                                                                                                                                                                                     |
| -------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                 | yes    | one schema, both slots. Migrations must stay compatible with the previous slot.                                                                                                                                                                           |
| Valkey                     | yes    | `VALKEY_WS_BROADCAST_ENABLED=true` — without it chat-service falls back to pod-local presence and messages do not cross replicas.                                                                                                                         |
| Object storage (SeaweedFS) | yes    | an attachment uploaded on Blue must be readable on Green.                                                                                                                                                                                                 |
| Keycloak / OIDC            | yes    | one client. Sessions survive cutover because nothing session-related is pod-local.                                                                                                                                                                        |
| LiveKit (AWS)              | yes    | **external.** One shared deployment, also used by nchat-dev. Both slots hand the browser the same URL and sign with the same key, so a cutover cannot move a call in progress to another media server. TURN strategy is not yet established — see 3b.3.4. |
| ClamAV                     | yes    | one scanner, `clamav:3310`.                                                                                                                                                                                                                               |
| auth-service avatar PVC    | yes    | ReadWriteOnce — see "Known limitation — auth-service".                                                                                                                                                                                                    |

---

## 3. Prerequisites

None of these are created by the scripts. `bootstrap.sh` checks for them and
stops with the exact missing name.

- **kube context** `nchat-prod-deployer` (override with `NCHAT_PROD_CONTEXT`).
  Every script refuses an unexpected context.
- **Namespace** `nchat-prod` must exist.
- **`jq`** wherever the scripts run, the production runner and an operator's
  machine alike. The release gates decide pod readiness with it and stop when it
  is missing; `release-digests.sh` already needed it on the runner.
- **Secrets**, provisioned via `docs/runbooks/sealed-secrets-rotation.md`:
  `nchat-secrets`, `nchat-postgres-runtime`, `nchat-postgres-migrator`,
  `nchat-file-encryption`, `ghcr-pull`.
  `nchat-postgres-migrator` is required by `infra/k8s/base/migrations/job.yaml`;
  without it the migration Job fails after the namespace is already half set up.
- **Stateful layer** publishing the Services `postgres`, `valkey`,
  `seaweedfs-filer` — applied by `make prod-stateful-apply`, once, before
  anything else. Section 3b below is the whole procedure, including the host
  directories that must exist first. `bootstrap.sh` refuses to run without it.
- **Secret `nchat-postgres-admin`**, additionally, for the stateful layer: it is
  the superuser PostgreSQL starts as and the one `postgres-bootstrap` connects
  as to create the runtime and migration roles. `bootstrap.sh` does not check
  for it because the release does not use it; `stateful.sh` does.
- **Topology file** (not committed), passed as `NCHAT_PROD_TOPOLOGY_FILE`:

  ```ini
  NCHAT_PROD_HOST=nchat.nic-labs.com
  NCHAT_PROD_PUBLIC_URL=https://nchat.nic-labs.com
  NCHAT_PROD_PREVIEW_ALLOW_CIDR=<operator network>/24
  NCHAT_PROD_LIVEKIT_URL=wss://<aws livekit host>
  NCHAT_PROD_LIVEKIT_CONNECT_SRC=wss://<aws livekit host> https://<aws livekit host>
  ```

  The two LiveKit values name the **external** AWS media plane and must carry
  the same host; `NCHAT_PROD_LIVEKIT_URL` is scheme-and-host only, because the
  LiveKit SDK appends its own paths. Neither may name `NCHAT_PROD_HOST`.

  The committed `topology.env` holds `REPLACE_ME_*` placeholders. A manifest
  still carrying one is refused before `kubectl` runs.

- **DNS and TLS** for the stable host, the `admin.` host and both preview hosts.
  The `Certificate` resource assumes a `letsencrypt-prod` ClusterIssuer; **this
  branch does not install cert-manager**.
- **Keycloak** with the production callback plus both preview callbacks as
  additional valid redirect URIs.
- **Database backup taken and a restore rehearsed.** Application rollback does
  not undo a migration — see "A migration that has to be undone".
- **Release images** built and pushed, with `artifacts/digest-<image>.txt` for
  all ten images (nine services plus `migrations`).

---

## 3b. The stateful layer

Everything under this heading is applied **once**, by its own command, before
the namespace is bootstrapped. It is deliberately not part of any release: a
`kubectl apply` over the database must never be in the blast radius of shipping
a new web image.

```text
stateful  →  shared  →  migrations  →  Blue
```

Manifests: `infra/k8s/overlays/k3s-prod/stateful/`.

### 3b.1 What it contains, and why exactly one of each

Blue and Green are release slots, not environments. Duplicating any of these per
slot would turn a cutover into a data migration.

| Object                          | Kind        | Shared by both slots because                                       |
| ------------------------------- | ----------- | ------------------------------------------------------------------ |
| `postgres`                      | StatefulSet | one schema; migrations must stay compatible with the previous slot |
| `postgres-bootstrap`            | Job         | creates `nchat_migrator` and `nchat_app` with separate grants      |
| `valkey`                        | StatefulSet | the WebSocket bus both slots' replicas subscribe to at once        |
| `seaweedfs` + `seaweedfs-filer` | StatefulSet | an attachment uploaded on Blue must be readable on Green           |
| `auth-service-avatars`          | PVC         | rendered by `shared`; bound here to `nchat-prod-auth-avatars`      |

`prod-stateful-check` fails if any of these is duplicated, carries a
`nchat.io/release-slot` label, or is named `*-blue` / `*-green`.

Two SeaweedFS Services, one workload: `seaweedfs` is the name the volume server
announces itself under (`-ip=seaweedfs`) and the filer dials to persist a chunk;
`seaweedfs-filer` exposes only port 8888 and is the name
`infra/k8s/base/configmap.yaml` and `bootstrap.sh` already use.

### 3b.2 Storage — physical paths and permissions

Four local PersistentVolumes, pinned to `srv-apps-01`, storage class
`local-hdd-geral`, **reclaim policy `Retain`** on all four.

| PersistentVolume          | Size | Host path                                    |
| ------------------------- | ---- | -------------------------------------------- |
| `nchat-prod-postgres`     | 30Gi | `/mnt/hdd-geral/k3s/nchat-prod/postgres`     |
| `nchat-prod-seaweedfs`    | 60Gi | `/mnt/hdd-geral/k3s/nchat-prod/seaweedfs`    |
| `nchat-prod-valkey`       | 10Gi | `/mnt/hdd-geral/k3s/nchat-prod/valkey`       |
| `nchat-prod-auth-avatars` | 1Gi  | `/mnt/hdd-geral/k3s/nchat-prod/auth-avatars` |

None of these directories is created by a manifest. Kubernetes does not create
the target of a `local` volume, and a manifest that pretended to would fail
later as a confusing mount error. Run this **on `srv-apps-01`, as root, before
the first apply**:

```bash
install -d -m 0750 -o 70    -g 70    /mnt/hdd-geral/k3s/nchat-prod/postgres
install -d -m 0750 -o 999   -g 999   /mnt/hdd-geral/k3s/nchat-prod/valkey
install -d -m 0750 -o 65532 -g 65532 /mnt/hdd-geral/k3s/nchat-prod/seaweedfs
install -d -m 0750 -o 65532 -g 65532 /mnt/hdd-geral/k3s/nchat-prod/auth-avatars
```

The owners are the UIDs each container runs as: PostgreSQL 70, Valkey 999,
SeaweedFS 65532, and auth-service 65532. `fsGroup` fixes up the group on mount
for the three StatefulSets, but the directory must already belong to the right
user or the first write fails.

Nothing here touches `/mnt/hdd-geral/k3s/nchat-dev/*`, and
`prod-stateful-check` fails on any path containing `nchat-dev`.

### 3b.3 Media plane — external, shared with nchat-dev

**Production provisions no media plane.** One LiveKit deployment runs on AWS,
outside this cluster; nchat-dev already uses it and nchat-prod uses the same
one. There is nothing to apply, no host port to reserve on `srv-apps-01`, and no
firewall rule to add there for media.

The endpoint is confirmed, not pending:

```ini
NCHAT_PROD_LIVEKIT_URL=wss://livekit-dev.nic-labs.com
NCHAT_PROD_LIVEKIT_CONNECT_SRC="wss://livekit-dev.nic-labs.com https://livekit-dev.nic-labs.com"
```

The `-dev` in that hostname is historical and does **not** mean production is
pointed at a development environment. It is the name of the one shared media
plane, which serves nchat-dev and both production slots alike. Renaming it is a
DNS change to schedule later, not a blocker for this release.

On the AWS host:

| Layer                 | What it does                                                                           |
| --------------------- | -------------------------------------------------------------------------------------- |
| Caddy                 | terminates TLS for `livekit-dev.nic-labs.com:443`, reverse-proxies to `localhost:7880` |
| LiveKit Server 1.9.12 | signalling and API on 7880/TCP, behind Caddy                                           |
| LiveKit RTC           | 7881/TCP and 7882/UDP, on the AWS host directly                                        |

That table is what a diagnostic session on the instance actually found. It found
**no TURN server**: no `coturn.service`, no coturn process, no listener on 3478
or 5349, and no `turn:` block in the `livekit.yaml` that was inspected. This
runbook therefore makes no claim that the media plane provides TURN — see
3b.3.4, which is an open item rather than a completed one.

Those ports are facts about that host, not configuration this repository sets —
the only thing production is configured with is the `wss://` address above,
which Caddy answers on 443. The instance's public address was observed as
`56.126.170.1` during diagnosis; nothing here depends on it, and nothing should
be configured with it, since it can change without notice.

That is a deliberate architecture, not a simplification:

- **No host-port contention.** A media server needs the host's own ports.
  srv-apps-01 has one set of them and nchat-dev holds them. A second local one
  would not get its own — it would fail to bind, or win the race after a restart
  and take development's media plane away.
- **WebRTC does not traverse Traefik.** The browser is handed the AWS host and
  dials it directly. Signalling and media never enter this cluster's gateway,
  which has no reason to carry them and would add a hop to every call.
- **A cutover cannot break a call.** Blue and Green are configured from one
  shared ConfigMap and one Secret, so both hand the browser the same URL and
  sign tokens with the same key. Promoting a release does not move anyone
  between media servers — see 3b.3.2.

#### 3b.3.1 How the pieces connect

```
browser
  └─ POST https://nchat.nic-labs.com/api/media/media/livekit/token
       └─ Traefik → media-service (Blue or Green, whichever the stable
            Service selects)
            └─ signs a JWT with LIVEKIT_API_KEY / LIVEKIT_API_SECRET
            └─ answers with { token, serverUrl: <LIVEKIT_API_URL> }
  └─ connects DIRECTLY to serverUrl over WSS
       └─ WebRTC handled entirely by the AWS deployment
```

Only the token request touches this cluster. Everything after it is between the
browser and AWS.

Three values, three different jobs — do not collapse them:

| Value                           | Where it lives                | What it is                                                                                                                                                          |
| ------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LIVEKIT_API_URL`               | `nchat-config`, from topology | the AWS host. media-service dials it for the API and readiness, AND returns it to the browser as `serverUrl`. Scheme and host only — the SDK appends its own paths. |
| `NCHAT_WEB_LIVEKIT_CONNECT_SRC` | `nchat-config`, from topology | the browser CSP allowlist for that same host, both schemes (`wss://` and `https://`).                                                                               |
| `LIVEKIT_API_KEY` / `_SECRET`   | `nchat-secrets` (sealed)      | the signing credentials. Never in a ConfigMap, never in topology.                                                                                                   |

`prod-blue-green-check` asserts that the first two name the same host, that the
host is **not** `nchat.nic-labs.com`, that the URL is `wss://` and carries no
path, that the CSP allows **both** `wss://` and `https://` for that host, and
that both slots read them from the shared ConfigMap. A render still carrying
`REPLACE_ME_PROD_LIVEKIT_URL` is refused by the deploy scripts before `kubectl`
runs.

#### 3b.3.2 Why Blue and Green share it

Both slots take the whole `nchat-config` through `envFrom` and the same
`nchat-secrets`. So:

- both hand the browser the identical `serverUrl`;
- both sign with the identical API key, so a token issued by Blue is honoured by
  the same LiveKit server after the cutover;
- a call established before a cutover is a browser↔AWS connection that neither
  slot is in the path of, so promoting Green does not interrupt it.

The only thing a cutover changes for media is which pod signs the _next_ token.

#### 3b.3.3 Prerequisites the operator owns

These are outside this repository and cannot be verified by any gate here. Do
them before the first release:

- [ ] **Topology file** carries the two confirmed values from 3b.3, verbatim.
- [ ] **API key/secret** sealed into `nchat-prod/nchat-secrets` — for the first
      release, the same pair dev uses, in production's own Secret. See 3b.4.
- [ ] **WebSocket reachability** from a client network:
      `curl -sSf https://livekit-dev.nic-labs.com/ -o /dev/null` and a WSS
      handshake.
- [ ] **TURN strategy determined** — see 3b.3.4. This is an open question, not
      a box to tick from this repository.
- [ ] **AWS security group / firewall** allows the client networks that will
      place calls, on the ports that deployment publishes (7880 via Caddy on
      443, 7881/TCP, 7882/UDP, plus whatever TURN ends up needing). Nothing is
      forwarded on srv-apps-01 for media.
- [ ] **Audio call** between two participants on production.
- [ ] **Video call** between two participants on production.
- [ ] **Screen share** verified.
- [ ] **Reconnect** verified: drop the network on one participant, restore it,
      and confirm the session recovers.
- [ ] **A call over a relay-forcing network** verified — see 3b.3.4. A direct
      call succeeding does not establish that WebRTC works for everyone.

Verify from inside the cluster that both slots can actually reach it — this is
the check that proves the media plane works, and no gate in CI can do it:

```bash
for slot in blue green; do
  kubectl -n nchat-prod exec deploy/media-service-$slot -- \
    wget -qO- --timeout=5 "$(kubectl -n nchat-prod get cm nchat-config \
      -o jsonpath='{.data.LIVEKIT_API_URL}' | sed 's#^wss://#https://#')/" \
    >/dev/null && echo "$slot → LiveKit reachable"
done
```

media-service's own `livekit-api` readiness probe does the equivalent on
startup: a slot that cannot reach the AWS deployment never becomes Ready, which
is the intended loud failure.

#### 3b.3.4 TURN — an open item, not a solved one

A diagnostic session on the AWS instance found LiveKit and Caddy and **no TURN
server**: no `coturn.service`, no coturn process, nothing listening on 3478 or
5349, and no `turn:` block in the `livekit.yaml` inspected. Nothing in this
repository configures TURN either, for production or for dev.

What that means, precisely: it is not established that clients behind a
restrictive NAT can complete a call. It is also not established that they
cannot — LiveKit may be reaching them over its own RTC ports, and dev has been
working. The honest statement is that the relay path is untested.

Why it matters: a peer behind symmetric NAT, or on a network that blocks UDP,
cannot connect to LiveKit's RTC ports directly. Such a client needs a relay, and
a WebRTC deployment without one fails for a fraction of users that is invisible
until they report it — corporate networks and some mobile carriers first.

So, before treating calls as production-ready:

- [ ] **Determine the AWS deployment's TURN strategy.** Ask what the media plane
      is expected to do for clients that cannot connect directly: LiveKit's
      embedded TURN (`turn:` in its config), a separate relay, a managed
      service, or nothing by design.
- [ ] **If TURN is needed, configure it on the AWS media plane** — there, not
      here. Production must not grow a local TURN server: `prod-stateful-check`
      rejects one, for the same host-port reason it rejects a local LiveKit.
- [ ] **Test a call across a network that forces relaying** — a mobile hotspot
      with UDP restricted, or a client firewalled off LiveKit's RTC ports. The
      point is to exercise the relay path, not to confirm the direct one.
- [ ] **Do not read a successful direct call as coverage.** Two participants on
      a permissive network prove the signalling and the media plane work; they
      prove nothing about the users who need a relay.

Until those are answered, calls are verified for direct-path clients only, and
this runbook says nothing stronger.

### 3b.4 Secrets

None are created by this repository or by any script here. The stateful layer
reads four:

| Secret                    | Keys it must carry                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `nchat-secrets`           | `VALKEY_PASSWORD` (stateful); `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (read by media-service in both slots) |
| `nchat-postgres-admin`    | `POSTGRES_ADMIN_USER`, `POSTGRES_ADMIN_PASSWORD`                                                            |
| `nchat-postgres-runtime`  | `POSTGRES_APP_PASSWORD` (and `DATABASE_URL` for the services)                                               |
| `nchat-postgres-migrator` | `POSTGRES_MIGRATOR_PASSWORD` (and `MIGRATIONS_DATABASE_URL`)                                                |

Provision them with `docs/runbooks/sealed-secrets-rotation.md`. **Do not copy
values from nchat-dev**: a shared credential makes the two environments one
blast radius.

`LIVEKIT_CONFIG` and `COTURN_CONFIG` are **not** production keys: they
configure a media-server process, and production runs none. Production
needs only the client credentials, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`,
in the shared `nchat-secrets` — the template
`infra/k8s/secrets/templates/nchat-secrets.template.yaml` already carries both.

#### 3b.4.1 LiveKit credentials — shared for the first release, by decision

The AWS LiveKit server currently has **exactly one API key configured**. So for
the first production release:

|                                                     |                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| LiveKit server                                      | the same one dev uses                                                     |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` **values** | the same pair dev uses                                                    |
| Kubernetes Secret holding them                      | **separate**: `nchat-prod/nchat-secrets`, never `nchat-dev/nchat-secrets` |

The distinction matters and is not a formality. Production reads its own Secret
in its own namespace, sealed for its own cluster scope; nothing in `nchat-prod`
references `nchat-dev`, and `prod-blue-green-check` fails on any manifest that
does. Only the two credential _values_ coincide, and only because the server
offers one key to authenticate against.

**No other value may be copied from dev.** `VALKEY_PASSWORD`, the PostgreSQL
credentials, `nchat-file-encryption` and the rest are production's own; a shared
one of those would make the two environments a single blast radius. Seal
production's `nchat-secrets` following
`docs/runbooks/sealed-secrets-rotation.md`, filling only these two keys with
dev's values and generating everything else fresh.

**This is a temporary accepted risk, not the target state.** While it holds, a
leaked dev key can mint tokens that production's LiveKit honours, and revoking
the key revokes it for both environments at once.

#### 3b.4.2 Rotation plan — a dedicated production key

Do this once production has stabilised, and treat it as closing the risk above.

**What is settled, and what is not.** LiveKit supports several key/secret pairs
at once, and adding a new one does not invalidate tokens already signed with the
old one. That is what makes the _credential_ side of this safe: the two keys
overlap, so nothing signed before the change stops being honoured at the moment
of the change.

That property is about the credentials, not about the server. Whether LiveKit
Server 1.9.12 re-reads `/etc/livekit/livekit.yaml` without restarting **has not
been verified**, so do not plan this as a zero-downtime operation. If the
installed version needs a restart to pick up the new `keys:` entry, calls in
progress on that server are dropped when it restarts — and that server is shared
with nchat-dev.

Before touching the server:

- [ ] Confirm from the installed version's own documentation or configuration
      whether it reloads `keys:` without a restart.
- [ ] If a restart is required, schedule a maintenance window.
- [ ] Notify users — of production **and** of nchat-dev — that calls in progress
      may be interrupted, since one server serves both.

Then:

1. **Add** a second key/secret pair to the AWS LiveKit server's `keys:` map,
   alongside the existing one, and apply it by whichever mechanism the previous
   step established: a reload if the version supports one, a restart inside the
   window otherwise. Confirm the server is serving again before continuing.
2. **Reseal** `nchat-prod/nchat-secrets` with the new pair, per
   `docs/runbooks/sealed-secrets-rotation.md`. Change nothing in `nchat-dev`.
3. **Roll out** both media-service slots so they pick it up:

   ```bash
   kubectl -n nchat-prod rollout restart deploy/media-service-blue deploy/media-service-green
   kubectl -n nchat-prod rollout status  deploy/media-service-blue deploy/media-service-green
   ```

   Restart both, not only the active slot: the standby must be able to sign
   valid tokens the moment a cutover selects it.

4. **Verify** a new call connects on production, and that dev is unaffected.
5. **Keep the old key in place** until every token signed with it has expired —
   they are short-lived, see `LIVEKIT_TOKEN_TTL_SECONDS`. Removing it earlier
   would reject sessions that are still legitimately authenticated.
6. **Only then** remove or restrict the old key on the server, per the
   operational plan agreed for that window. Note that this is a second change to
   the server's configuration and carries the same reload-or-restart question as
   step 1.

Rollback at any point before step 6 is resealing the previous pair and repeating
step 3; the old key is still on the server, so this needs no server-side change.

### 3b.5 Applying it

```bash
make prod-stateful-check          # offline; no cluster needed
make prod-stateful-apply          # requires the nchat-prod-deployer context
```

`stateful.sh` validates before it writes: the kube context, the namespace, the
four Secrets, and that any PersistentVolume that already exists matches this
overlay's path, storage class and reclaim policy. It then applies and waits for
all three workloads plus the bootstrap Job.

It **never** deletes a PersistentVolume, a claim or a StatefulSet. Its only
`delete` is the completed `postgres-bootstrap` Job, whose pod template is
immutable once finished; every statement that Job runs is idempotent.

### 3b.6 Verifying it

```bash
kubectl get pv | grep nchat-prod          # Bound, RECLAIM POLICY Retain
kubectl -n nchat-prod get pvc             # data-postgres-0, data-valkey-0,
                                          # data-seaweedfs-0, auth-service-avatars
kubectl -n nchat-prod get svc postgres valkey seaweedfs seaweedfs-filer
kubectl -n nchat-prod get statefulset,deployment,job
```

Each dependency, individually:

```bash
# PostgreSQL — and that the two roles exist with the right grants
kubectl -n nchat-prod exec statefulset/postgres -- pg_isready
kubectl -n nchat-prod logs job/postgres-bootstrap

# Valkey — authenticated, so an unauthenticated PING must be refused
kubectl -n nchat-prod exec statefulset/valkey -- valkey-cli ping   # expect NOAUTH

# SeaweedFS — the filer is what file-service consumes, not the master
kubectl -n nchat-prod exec statefulset/seaweedfs -- wget -qO- http://localhost:8888/
kubectl -n nchat-prod exec statefulset/seaweedfs -- wget -qO- http://localhost:9333/cluster/status

# The media plane is NOT here — nothing to check in this namespace. Its
# reachability is verified from inside the slots instead; see 3b.3.3.
```

A `PersistentVolumeClaim` stuck in `Pending` almost always means the host
directory from 3b.2 does not exist, or is owned by the wrong UID.

### 3b.7 Backup and restore

`Retain` protects against a deleted claim. It does not protect against a corrupt
database, a bad migration or a failed disk, and none of it is a backup.

Take a dump before every release, keep it off `srv-apps-01`, and rehearse the
restore. The first-production checklist requires both.

#### 3b.7.1 Why the roles matter here

This database runs a least-privilege model: `nchat_migrator` owns the `auth`,
`chat` and `files` schemas and everything in them and is the only role that runs
DDL; `nchat_app` has DML and nothing more; the admin role owns neither and is
used only to administer the server.

Restoring ignores that model unless you make it not. `pg_restore` gives every
restored object to **whoever runs it**, so a dump restored by the admin produces
a database where the admin owns all 51 tables. `nchat_migrator` can then no
longer `ALTER` them, so the next migration fails — and `grant-runtime.sql` fails
with it, which takes `nchat_app`'s access down too. Nothing reports this at
restore time; the database looks complete and is unmaintainable.

The procedure below therefore **dumps as the admin and restores as
`nchat_migrator`**, which puts ownership back exactly where the model expects
it. `scripts/db/postgres-restore-test.sh` proves both halves on a real
PostgreSQL, including the admin-restore failure, so the reasoning here cannot
drift from the behaviour.

#### 3b.7.2 Backup

```bash
kubectl -n nchat-prod exec statefulset/postgres -- sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" pg_dump \
    --username="$POSTGRES_USER" \
    --format=custom --no-owner --no-privileges \
    --dbname=nchat
' > "nchat-prod-$(date +%F).dump"
```

Read that command in three parts:

- **`--username="$POSTGRES_USER"`** names the role explicitly. Without it
  `pg_dump` connects as the container's Unix user, `postgres`, which is not the
  role this deployment configures — the admin user comes from
  `nchat-postgres-admin/POSTGRES_ADMIN_USER`. The admin role is the right one to
  dump with because it can read every object regardless of owner; `nchat_app`
  cannot read what it has no grant on, and dumping as `nchat_migrator` would
  miss anything outside its schemas.
- **`PGPASSWORD="$POSTGRES_PASSWORD"`** takes the password from the environment
  the pod already has, inside the container. It is never typed, never passed as
  an argument where `ps` would show it, and never printed. Both variables are
  expanded by the shell **inside** the pod — hence the single quotes, which stop
  your own shell from touching them.
- **`--no-owner --no-privileges`** strips ownership and grants from the dump.
  They are re-established on restore by the role that runs it and by
  `grant-runtime.sql`, which is what makes the restore reproducible rather than
  dependent on the roles happening to exist with the same names.

#### 3b.7.3 Restore

Into an empty database, with the roles already bootstrapped:

```bash
# 1. Recreate the database. Destructive and deliberate.
kubectl -n nchat-prod exec statefulset/postgres -- sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" psql --username="$POSTGRES_USER" --dbname=postgres \
    -c "DROP DATABASE IF EXISTS nchat" -c "CREATE DATABASE nchat"
'

# 2. Recreate the roles and schema ownership by re-running the stateful layer.
#    Its bootstrap Job is idempotent, and stateful.sh refuses to touch a Job
#    that is still running rather than interrupting one.
make prod-stateful-apply

# 3a. Put the migrator credential inside the pod as a 0600 pgpass file. It
#     arrives on stdin, so it never appears in an argument list, in your shell
#     history, or in the pod's process table.
kubectl -n nchat-prod get secret nchat-postgres-migrator \
  -o jsonpath='{.data.POSTGRES_MIGRATOR_PASSWORD}' | base64 -d |
  kubectl -n nchat-prod exec -i statefulset/postgres -- sh -c '
    umask 077 && { printf "*:*:nchat:nchat_migrator:"; cat; printf "\n"; } > /tmp/.pgpass'

# 3b. Restore AS nchat_migrator, so it owns what it restores.
kubectl -n nchat-prod exec -i statefulset/postgres -- sh -c '
  PGPASSFILE=/tmp/.pgpass pg_restore \
    --username=nchat_migrator --host=127.0.0.1 --dbname=nchat \
    --no-owner --no-privileges --exit-on-error
' < nchat-prod-YYYY-MM-DD.dump

# 3c. Remove it, whether or not the restore succeeded.
kubectl -n nchat-prod exec statefulset/postgres -- rm -f /tmp/.pgpass
```

`POSTGRES_MIGRATOR_PASSWORD` is not in the postgres pod's environment — it
belongs to `nchat-postgres-migrator`, which only the migration Job mounts. Step
3a is how it reaches one command without being typed, echoed, or passed as an
argument: `kubectl exec` arguments are visible in the pod's process table and in
the API server's audit log, so a `PGPASSWORD=...` on the command line would put
a production credential in both.

`--host=127.0.0.1` forces a TCP connection, so PostgreSQL performs password
authentication. Over the Unix socket the container's `trust`/`peer` rules can
apply instead, and the restore could silently run as the wrong role — which is
the exact failure this whole procedure exists to prevent.

Then re-apply and verify runtime grants as `nchat_migrator` using the
migrations image that owns the restored schema. When recovering the same
schema version, run `scripts/db/grant-runtime.sql` from that image before
admitting application traffic: it re-applies the grants and, once chat/000078
exists, verifies the effective message sequence ACL, ownership and activation
state before its transaction commits. For a deliberate schema upgrade, use the
digest of the intended target migrations image and run `run-migrations.sh up`.

```bash
bash scripts/db/run-migrations.sh up
```

#### Message sequence activation (chat/000078)

Migrations 000078 and 000079 only expand the schema. Nothing is numbered until
an operator activates sequencing, and a migration run never activates it.

1. **Expansion locks and window.** Measure, on a restored copy of production,
   the size of `chat.messages` (`pg_total_relation_size`), the duration of one
   sequential scan of it and the write rate at the planned time.
   - 000078 adds the nullable sequence and the constant default for historical
     eligibility without rewriting messages. It takes `ACCESS EXCLUSIVE` on `chat.messages`. While that
     request waits behind a long transaction, every later read **and** write of
     the table queues behind it. `lock_timeout = 5s` bounds that queue; a
     timeout fails the Job with nothing applied, to retry in a quieter moment.
   - 000079 builds the two partial unique indexes under `SHARE`: reads
     continue, writes wait for the whole build. The build scans the entire table
     even though both indexes start empty. `lock_timeout = 5s` bounds only the
     wait for the lock; `statement_timeout = 60s` bounds the build itself.
   - If the measured scan does not fit comfortably within 60s and the approved
     write pause, build both indexes beforehand with `CREATE UNIQUE INDEX
CONCURRENTLY`, outside any transaction, using exactly the definitions in 000079. The migration then skips them (`IF NOT EXISTS`). Activation refuses
     an index that is invalid or whose definition differs, so a failed
     concurrent build must be dropped and rebuilt, never ignored.
2. **Run the migrations Job** of the release digest. Post-up re-applies the
   runtime grants and verifies them; it never activates. The schema is now
   "expanded": writers keep publishing with null sequences.
3. **Provision the release coordination record.** After applying the named
   ConfigMap permission in the production bootstrap RBAC, have the cluster
   administrator create the record once, before allowing release operations
   to run through the new control plane:

   ```bash
   kubectl create configmap nchat-message-sequence -n nchat-prod \
     --from-literal=schema=nchat-message-sequence/v1 --from-literal=phase=open \
     --from-literal=holder= --from-literal=approval= --from-literal=origin= \
     --from-literal=manifest_blue= --from-literal=manifest_green=
   ```

   Keep this object with the release control plane's recovery records. A missing
   or unreadable object blocks all four release operations. Prepare eligible
   releases through the updated pipeline before activation so the approved,
   sealed manifests for both deployed slots are retained. Manual deploys must
   supply the trusted build manifest via `NCHAT_PROD_RELEASE_MANIFEST_DIR`.

4. **Activate** through **Activate production message sequencing** on `main`,
   with the recorded approval reference. The job uses the production
   environment and the same concurrency group as prepare, cutover and rollback.
   Install the reviewed host-side runner guard that permits this exact workflow
   and ref before dispatch.
   The production environment supplies `NCHAT_MESSAGE_SEQUENCE_DATABASE_URL`
   (passwordless URI with the required TLS settings) and
   `NCHAT_MESSAGE_SEQUENCE_PGPASS`. The script also takes the same Kubernetes
   lock as the manual release entry points. A lock held by an interrupted
   process requires an administrator to verify the original mutation stopped
   before clearing that exact holder value. The lock has no automatic expiry.

   Each deployed slot must prove one settled SHA and release ID, the writer
   contract in that commit, a verified manifest from the trusted build, and the
   image in the Deployment and each Pod, including non-Ready and terminating
   Pods. The deploy runner needs authenticated read access to the registry and
   Docker Buildx if the runtime reports the platform digest within an OCI index.
   The workflow persists activation intent before calling PostgreSQL. Only a
   successful database operation changes it to `active`. If the SQL result is
   uncertain, release mutations remain blocked. Investigate the database state
   and retry the approved workflow with the original reference. Do not reset
   the record to `open`.

   SQL records `session_user`, the workflow run, attempt and numeric actor ID,
   the approval reference and the proved releases. Under a two-second
   `ACCESS EXCLUSIVE` lock timeout, it checks the indexes, ownership and runtime
   ACLs, refuses any legacy pending row and switches the protected history
   default to false. The same transaction installs assignment and an independent
   `AFTER INSERT` validator. Routine edits and soft deletes of historical rows
   can still proceed. Local synthetic testing can call the SQL file directly.
   Production access by the database owner or a superuser through `psql`
   bypasses the Kubernetes intent and workflow coordination. Keep that route
   under administrative change control and reconcile both systems before serving.

5. **Backfill history** as the migration owner, outside any deploy:

   ```bash
   MIGRATIONS_DATABASE_URL='postgresql://nchat_migrator@<host>:5432/nchat' \
     bash scripts/db/backfill-message-seq.sh all 500
   ```

   It refreshes the `message_seq` statistics first (without them the planner
   can sort the remaining history on each batch), numbers marked rows in batches of at most
   2000 rows, one transaction per batch with its checkpoint, prints progress per
   conversation and finally the count still unsequenced. Re-run the same
   command after an interruption: it resumes from the checkpoints. The advisory
   key `(1216, 1)` keeps two runs from interleaving without blocking writers.
   The immutable eligibility flag determines membership in history.
   `created_at` and `id` only determine order within that set.

6. Before enabling any future sequence reader, verify in an approved window
   that no visible message lacks a sequence and that history follows
   `(created_at, id)`:

   ```sql
   SELECT count(*) AS missing
   FROM chat.messages
   WHERE status IN ('active', 'deleted') AND message_seq IS NULL;

   WITH history AS (
     SELECT message_seq, lag(message_seq) OVER (
       PARTITION BY workspace_id, channel_id, dm_conversation_id
       ORDER BY created_at, id
     ) AS previous_seq
     FROM chat.messages
     WHERE message_seq <= 0
   )
   SELECT count(*) AS out_of_order
   FROM history
   WHERE previous_seq >= message_seq;
   ```

**Inconsistent activation.** Readiness checks catalog definitions, enabled
triggers, function configuration and identity, owners, grants, valid indexes
and data against the counter bounds. The database records object identities at
activation. Recreating a trigger with the same definition leaves the recorded
identity different. Activation, backfill and normal runtime grants refuse
that state. While the insert validator survives, loss of assignment rejects
publication with SQLSTATE `55000`.

**Logical restore.** Keep application connections off the destination. Use a
trusted archive with a recorded SHA-256 and a message sequence proof captured
from the healthy source at the same snapshot. For a quiescent source, keep
writes stopped until both the proof and dump finish. For an online dump, use
one `REPEATABLE READ READ ONLY` session to run
`SELECT message_sequence_private.backup_proof(), pg_export_snapshot();`.
Pass that snapshot to `pg_dump --snapshot` and keep the exporting session open
until the dump finishes. Store the proof with the archive seal in the trusted
backup store and verify that binding before restore. Create a fresh database
and restore as `nchat_migrator`. The activation records its database as the
pair of the cluster's `system_identifier` (from `pg_control_system()`) and the
database OID, and the proof covers that origin. A new cluster may reuse the
source OID: the first database of every cluster initialized from the same
manifest gets the same one, so a restore there is accepted. In the source
cluster, never restore over a database dropped and recreated under the source
OID (`CREATE DATABASE ... OID`): that pair is the original database, and the
recovery refuses it. Create the destination with a new OID instead. Every
control function needs `EXECUTE` on `pg_control_system()`, which PostgreSQL
grants to `PUBLIC`. Without it, activation, readiness checks, backup proofs and
recovery fail closed. Replacement catalog identities report `inconsistent`
until an authorized run of:

```bash
psql -X -v approval_ref='<approval-ref>' -v backup_proof='<verified-source-proof>' \
  -f scripts/db/recover-message-seq-restore.sql "$MIGRATIONS_DATABASE_URL"
```

The recovery checks that the database (cluster and OID) and protected objects
have replacement identities, compares definitions, verifies the source proof
against the restored messages, counters and origin, checks ownership and grants,
and audits the migration identity, the approval, and the source and destination
cluster and OID. Run the unmodified runtime grant hook afterwards. Check
that the next publication continues above the restored counter before reopening
traffic. `pg_upgrade` keeps the database OID but replaces the trigger and
function identities, so neither recovery accepts it: plan a major-version
upgrade as a logical restore with a source proof.

**Assignment-only repair.** Hold writers out of the database. Recreate the
assignment trigger with the exact migration definition and keep the other
controls in place. The assignment recovery script requires a proof captured
on the healthy source before the incident, with the same sequence metadata
and counters, the same cluster and database OID, and the original identities
on the remaining controls. It records `assignment` in the recovery audit and
preserves the counters.

```bash
psql -X -v approval_ref='<approval-ref>' -v backup_proof='<verified-source-proof>' \
  -f scripts/db/recover-message-seq-assignment.sql "$MIGRATIONS_DATABASE_URL"
```

If another control changed or the publication interval cannot be proved,
leave the database inconsistent and use a separately approved incident
recovery with authoritative evidence. An owner or superuser can
alter catalogs, data and audit rows or forge backup inputs. Database evidence
cannot attest to those administrative actions, so preserve independent backup
and administrative logs.

Application rollback moves traffic and does not run migrations. The rollback
schema gate (`rollback-schema-gate.sh`, run from `main`) applies whenever
000078 may be applied, judged from the control plane's migrations as well as
from the current and target releases. It admits a target whose
`infra/k8s/base/services/chat-service/deployment.yaml` declares the writer
capability, or one listed in `scripts/ci/message-sequence-writer-qualifications.txt`
with its evidence and descending from the contract commit recorded there.
A database recovery with an older contract requires its own reviewed procedure.
Never apply an older migrations image or grant hook to an expanded schema.
If that hook runs by mistake, the private counter and guard still prevent
adulteration; run the current `grant-runtime.sql` before readmitting traffic.
A deliberate down of 000079 and 000078 removes the ordering values, the
activation record and the fencing. Do not use down as an application rollback
after a consumer depends on message sequences.

**Never run the downs of 000079 and 000078 while `chat.message_exposure` holds
rows** (migration 000086, #1364). Each bit there is evidence that a reader was
shown the message with that `message_seq`; without the numbers it is evidence of
nothing, and nothing can rebuild it. `migrate.sh` goes down from the newest
migration, so it stops at 000086, which refuses while there are rows and is not
left dirty. The files of 000079 and 000078 were already applied and cannot carry a
check of their own: run by hand with `psql`, **nothing stops them**. Check first:

```sql
SELECT EXISTS (SELECT 1 FROM chat.message_exposure);  -- must be false
```

Deleting exposures to make a down, a renumbering or a recovery possible is not a
maintenance procedure. If an incident invalidates the sequences of a conversation
with exposures, stop collecting and reading them and escalate to a reviewed
recovery that keeps each bit on its message. A restore must bring messages,
counters and exposures from one snapshot.

From #1217 on, chat-service reads `message_seq` to keep a shadow read claim,
`read_seq` and `read_seq_advanced_at` in `chat.conversation_read_state`
(migration 000080). Unwinding down to 000078 therefore follows one order:

1. Remove every incompatible consumer: no slot, idle ones included, runs #1217 or
   later (which covers #1316 and #1218), and no client depends on the values.
2. Run the down of any chat migration newer than 000081. For 000089 (the collection
   gate, #1364 E7), it refuses while the gate is open, and
   `CHAT_MESSAGE_EXPOSURE_ENABLED` must be off everywhere. It keeps the exposures and
   forgets who was given notice. For 000088
   (`message_exposure_removal`), `CHAT_MESSAGE_EXPOSURE_ENABLED` must be off
   everywhere, which the database cannot check: without its barrier, a write already
   running can bring back what an account deletion removed. It keeps the exposures.
   For 000087 (read receipt
   policy and access marks), it refuses while any workspace allows receipts, and
   `CHAT_MESSAGE_EXPOSURE_ENABLED` must be off everywhere, which the database
   cannot check. It removes the policy and keeps the exposures. For 000086
   (`message_exposure`), it runs only while the table is empty (above). For 000084
   (`unread_seq`, #1221), every slot must first run a release before #1221, and
   the capability of section 16h must never have been opened: after that, the
   floor is #1221 and the frontier is not disposable. The down enforces it: it
   refuses, before anything is marked dirty, once the opening was recorded on the
   database, while a chat-service from #1221 on is connected, and while
   `unread_seq` holds values. #1221 writes values from its first read state, so
   the last refusal is the normal case. Only after step 1 is proved, idle slots
   included, and with its own approval, the migration owner discards them:
   `UPDATE chat.conversation_read_state SET unread_seq = NULL`. Never do that to
   get past another refusal. Leaving the column in place is always safe.
3. Run the down of 000081 (`unread_epoch`, #1316, below).
4. Run the down of 000080 (`read_seq`).
5. Run the downs of 000079 and 000078 as above.

Step 1 takes production below the rollback floor of section 16g, so it needs the
explicit approval described there. Rolling back the application
alone needs no migration: an older release never names the new columns, and
`read_seq` just stops advancing. From #1218 on, `POST …/read` also returns both
values, so an application rollback makes them disappear from the response, and a
target before #1218 also reintroduces SEC-02 (section 16g). The down of 000080 discards the shadow claim for good. Do not run it while any slot
runs #1217 or later (its read endpoint would fail) or while any client, #1221 or
#1224 depends on the values: from then on it is a contract operation with its
own review. The comment inside the down file predates #1218. A later up starts
every claim at NULL again. A logical restore from one snapshot
keeps `read_seq` consistent with `message_seq`, and an assignment recovery
keeps the counters, so neither renumbers. A conversation with exposures (#1364) is
never renumbered. A future procedure that renumbers one without them must clear `read_seq`, `read_seq_advanced_at` and `unread_seq` for it
in the same approved change, never remap them, and seed `unread_seq` again
(section 16h).

From #1316 on, `chat.conversation_read_state` also holds `unread_epoch`
(migration `000081`), which guards manual "mark as unread" rewinds against
in-flight `POST …/read` writes. This is an explicit, documented exception to
migration `000069`'s "only ever moves forward" invariant: `POST …/unread`
sets `cursor_created_at`/`cursor_message_id` to the visible message **before** the
chosen one, and `last_read_at` to one microsecond below that preceding message.
When there is none, the cursor is NULL and `last_read_at` is one microsecond below
the chosen message. A previous release that reads only `last_read_at` sees the
conversation as unread from the preceding message on. `read_seq` and
`read_seq_advanced_at` are not part of the exception: a rewind leaves them alone,
so finding `read_seq` ahead of the rewound cursor is expected.

When reading a row during an incident, keep in mind what #1316 does today. This is
inherited behaviour, not an approved product decision (ADR-0006 §14.4):

- The position is written without comparison. Choosing a message ahead of the
  cursor moves it **forward** and hides unread messages, so the claim "never
  hiding unread messages" in the comment of 000081 does not hold in that case. The
  file is not edited because its checksum is recorded.
- The operation is not idempotent. A repeated or late request increments
  `unread_epoch` again and can undo a newer read. Do not replay it by hand.

Rolling back the application alone needs no migration, but open tabs may need a
reload (section 16g). To run the down of `000081`, move every slot, idle ones
included, to a release older than #1316 first: a #1316+ pod names `unread_epoch`
in the sidebar, the read and the unread queries, and all three fail without it.
The down discards every epoch, and a later up starts them at 0. A tab that kept a
higher epoch would then have its reads refused until reloaded (deduced from the
comparison, not tested).

**Access contexts after a restore (migration 000087, #1226).** A restore brings
back the revocation marks of its time, and with them exposure contexts that were
revoked since. From 000087 on, run this as `nchat_migrator` after any logical
restore, snapshot or point-in-time recovery, after a `TRUNCATE` and after
maintenance under `session_replication_role = replica`, **before admitting
traffic**:

```bash
psql -v ON_ERROR_STOP=1 -f scripts/db/invalidate-exposure-contexts.sql "$MIGRATIONS_DATABASE_URL"
```

It gives each workspace a new mark, changes no receipt or policy, and can be
repeated. Clients get a new context with their next sidebar. From 000089 on it also
**closes the collection gate**, and opening it again needs the reference of this
recovery. A logical restore is closed even before that, because the gate only holds
for the database it was opened in. A snapshot or a point-in-time recovery keeps that
identity: there, fencing and this script are the only protection. The whole order,
with the notices and the policies, is §5 of
[`read-exposure-rollout-1364.md`](read-exposure-rollout-1364.md).

**Account deletions after a restore (migration 000088, #1226).** A restore also
brings back the exposures of every account permanently deleted since the backup.
Before admitting traffic, delete those accounts again and repeat the removal for each
one, with the ids kept by whoever deleted them. As `nchat_migrator`, until it returns
no row:

```sql
SELECT count(*) FROM chat.remove_deleted_account_exposures('<user id>', 500);
```

It refuses an account that is not permanently deleted (SQLSTATE `55000`): restore the
deletion first, never work around it. No flow deletes accounts for good today, so the
list is empty until one exists. The contract is §8.3 of the same document.

**Before turning it on**, among the other items of the gate, the users must have been
given notice: [`read-receipt-notice-1226.md`](read-receipt-notice-1226.md).

**Turning it off** (section 16i) stops collection at once and keeps what was recorded. Open tabs get
`404`, drop what they had pending and stop. A tab that got a `404` from an old slot during a
switch also stops for that conversation until it is reloaded: exposures are lost, never
invented. Watch `chat_message_exposure_requests_total{result}`: `stale` rises after a
restore, a policy change or a revocation, and a sustained `error` is a fault.

#### 3b.7.4 Verifying a restore

A restore is not finished until these hold. Run them before letting traffic in:

```bash
# Every schema and table belongs to nchat_migrator — not to the admin role.
kubectl -n nchat-prod exec statefulset/postgres -- sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" psql --username="$POSTGRES_USER" --dbname=nchat -tA -c "
    SELECT tableowner, count(*) FROM pg_tables
    WHERE schemaname IN (''auth'',''chat'',''files'') GROUP BY 1"
'
```

Expect one row, `nchat_migrator`. Any row naming the admin role means the
restore was run by the wrong role: drop the database and repeat 3b.7.3 rather
than trying to repair ownership in place.

Then confirm a migration still applies (`make migrations-status` and, if
anything is pending, `make migrations-up`), and that the application can read
and write — the smoke in section 6 covers the second.

To rehearse all of this without a cluster, on any machine with Docker:

```bash
make db-restore-test
```

It bootstraps the roles with the production Job's own script, migrates, dumps,
restores, and then requires that `nchat_migrator` can still apply DDL, that
`nchat_app` still cannot, and that a restore run by the admin role leaves the
database unmigratable — so the failure mode stays proven rather than remembered.

---

## 4. First production — bootstrap

Blue is the baseline by definition; Green is the next candidate and is not
deployed.

Bootstrap runs as `nchat-prod-deployer` and requires the administrative
provisioning to be done first — the deployer's RBAC and the lifecycle record
(see "Who creates the record" below). It does not create the record: it checks
for it before applying anything and stops, naming
`bootstrap-release-state.sh`, when it is absent, unreadable or invalid.

```bash
NCHAT_PROD_RELEASE_SHA=<40-hex commit sha> \
NCHAT_PROD_TOPOLOGY_FILE=/secure/path/topology.env \
NCHAT_PROD_RELEASE_MANIFEST_DIR=/secure/path/release-manifest \
make prod-blue-green-bootstrap
```

The sealed manifest is the only description of the release bootstrap accepts.
It takes the image digests **and** the release identity from it, into a
temporary directory of its own, so the images Blue runs and the identity Blue is
annotated with cannot come from two places and disagree. There is deliberately
no `ARTIFACTS_DIR` here: a separately-supplied set of digests would be exactly
that second source.

It validates the context, the namespace, every required Secret and the stateful
layer **before** applying anything; then applies the shared half, runs the
migration Job once, deploys Blue and waits for every workload.

The stable Services render selecting `blue`, so Blue is live the moment the
shared half is applied — which is why bootstrap ends by telling you **not** to
publish the address until the baseline smoke and the authenticated smoke below
are complete.

The full first-production sequence:

```bash
# 1. establish Blue
#    The sealed manifest carries both the images and the release identity.
NCHAT_PROD_RELEASE_SHA=<sha> NCHAT_PROD_TOPOLOGY_FILE=... \
  NCHAT_PROD_RELEASE_MANIFEST_DIR=/secure/path/release-manifest \
  make prod-blue-green-bootstrap

# 2. confirm what the cluster now holds
make prod-blue-green-status

# 3. automated baseline smoke — note --baseline
make prod-blue-green-smoke ARGS="--target blue --baseline"

# 4. complete the authenticated checklist it prints, on the preview hosts

# 5. only then publish the address
```

### Why `--baseline` exists, and when it does not apply

A candidate smoke refuses a slot that already holds production traffic: smoking
the live slot proves nothing about the release being validated. On the first
launch there is no previous slot to serve while Blue is checked, so Blue is both
the baseline and the thing under test, and that rule would make the launch
impossible to complete.

`--baseline` is accepted only when **all** of these hold:

- the target is `blue`, the baseline slot;
- every stable Service selects it, with no mixed state;
- Green has never been deployed.

Once Green exists the namespace is past its baseline and the flag stops being
available. It does not promote anything, it does not relax any other check, and
it is **not** used in normal releases — see "Automated smoke".

---

## 5. Identifying a release

Every workload of a slot is stamped with the same two annotations:

```yaml
metadata:
  annotations:
    nchat.io/release-sha: <commit sha>
    nchat.io/release-id: <sha-256 of the sealed release manifest>
```

**A commit is not a release.** Two builds of one commit do not produce the same
images: buildx stamps provenance and an SBOM into every layer set, so the
digests differ even though nothing in the source did. `nchat.io/release-sha`
therefore says which code a slot is running and cannot say which _bytes_.

`nchat.io/release-id` is what says that. It is the SHA-256 that seals the
release manifest — the value in `release-manifest.sha256`, the one `sha256sum
-c` verifies — and because the manifest carries all eleven image digests, the
identity changes the moment any one of them does. Rebuild the same commit and
you get a different release id, which is precisely the event a source SHA
cannot report.

Images are pinned by digest (`image@sha256:…`). Mutable tags — `latest`, `main`,
`develop`, `stable`, `prod` — are rejected by `prod-blue-green-check`.

```bash
make prod-blue-green-status
```

reports each slot as `CONSISTENT <sha>:<release id>`, `NOT DEPLOYED`, or
`MIXED` with a per-workload breakdown. A slot is only promotable when it is
CONSISTENT, and workloads that agree on the commit but not on the release id are
MIXED — that is a slot half-replaced by a rebuild.

A slot is judged from its Deployments first: none of them is `NOT DEPLOYED`,
only some of them is `MIXED`, all of them with one still rolling out is
`ROLLING OUT` whatever its pods carry, and only then are the Ready pods read and
compared. The per-workload lines printed under a verdict are the observation
that produced it, never a second read. The identity compared is still
`<sha>:<release id>`.

`status`, `cutover` and `rollback` report the slot as it is now, from one
observation, and refuse anything short of CONSISTENT without waiting for it to
change. Only the **candidate smoke**, which runs right after `rollout status`,
may wait briefly: the replaced pods can stay Ready through their 60s grace
period, so when a workload's Ready pods disagree with each other it observes
again, every 5s for up to 90s. Nothing else is waited for there either. A
disagreement that outlasts the window stays MIXED; a missing annotation, a
workload with no Ready pod, or workloads that each agree internally but differ
from one another are MIXED at once; and a read that fails (API, RBAC, context,
a Deployment or pod list) stops every command on the spot, without retrying.

---

## 6. Migrations

**Expand/contract.** Blue and Green share one schema, so an up migration may add
freely but must not take anything away from the release still running. The gate:

```bash
make migrations-check
```

It rejects `DROP TABLE/COLUMN/TYPE/CONSTRAINT/DEFAULT`, `RENAME
TO/COLUMN/CONSTRAINT/VALUE/ATTRIBUTE`, `SET NOT NULL` and column type changes
unless the file declares:

```sql
-- nchat:blue-green contract-phase <why this is safe now>
```

**Historical migrations are never edited.** The runner stores a SHA-256 of each
file (`scripts/db/migrate.sh`) and refuses to continue when it changes, so
annotating an applied migration would block every deployment that has already
run it. Migrations written before this policy are listed in
`scripts/ci/blue-green-migration-exceptions.txt` instead. That list is closed.

Not enforced: a `CREATE INDEX` that locks a large table. `CONCURRENTLY` cannot
run inside a transaction and every migration here must be transactional, so this
stays a review item — check it by hand for large tables.

**Execution is once per release**, as a Job named after that release
(`nchat-migrations-<first 12 characters of the release SHA>`, with the full SHA
in the `nchat.io/release-sha` annotation) and with
`backoffLimit: 0`. An init container would run once per replica and once per
slot. A failed migration blocks the release rather than being discovered later.

---

## 7. Deploying the candidate

Run it from an up-to-date checkout of the default branch — the control plane —
naming a separate checkout of the release (for example
`git worktree add ../nchat-release <40-hex commit sha>`):

```bash
NCHAT_PROD_RELEASE_SHA=<40-hex commit sha> \
NCHAT_PROD_TOPOLOGY_FILE=/secure/path/topology.env \
ARTIFACTS_DIR=./artifacts \
make prod-blue-green-deploy-release RELEASE_CHECKOUT=../nchat-release
```

The control plane first checks that the release may start at all (section 16c:
once manual presence was enabled, a release whose readers ignore it is refused
before anything runs), then runs the release's own `deploy.sh` from the release
checkout. `ARTIFACTS_DIR` is resolved where you typed it. The former
`make prod-blue-green-deploy` is retired.

In order: validate context and namespace → read the active slot from the cluster
→ pick the opposite as candidate → render and pin digests → capacity preflight →
run migrations → apply the candidate → wait for every workload to be Ready.

It does **not** cut over, and it never patches a Service.

### Capacity preflight

Compares what the candidate _adds_ against the namespace ResourceQuota (cpu,
memory, pods) and the cluster's allocatable capacity minus what is already
committed. Pods that are `Pending` but already bound to a node are counted —
they hold their reservation while pulling images or attaching volumes.
`Succeeded` and `Failed` pods do not.

How much a candidate adds depends on whether its slot already exists:

| Situation                                                                   | Additional demand                                     |
| --------------------------------------------------------------------------- | ----------------------------------------------------- |
| **First deploy of a slot** — the other slot is live, this one has never run | the whole slot: replicas × per-pod requests           |
| **Redeploy of an existing slot** — normal second and later cycles           | the rollout's peak, minus what the slot already holds |

For a redeploy the preflight reads the slot's **current** state from the
cluster — each Deployment's replica count _and_ its per-pod CPU and memory
requests — and models the worst instant of the rolling update:

- Kubernetes caps a Deployment's total pods at `replicas + maxSurge` while the
  replacement runs;
- the new ReplicaSet never exceeds `replicas`, the old one never exceeds what is
  already running;
- within those limits the peak is the arrangement holding as many of the
  expensive pods as they allow.

Additional demand is that peak minus what the slot already contributes, per
resource, never below zero.

Reading the current requests is what makes an increase correct. A release going
from 2 × 100m to 2 × 1000m with `maxSurge: 1` needs **+1900m**, not the +1000m
that costing one surge pod at the new price would suggest — its final state
alone is 1800m more than the cluster holds. A release that _lowers_ its requests
is not charged as though it were all new, and one that scales a slot **down**
adds nothing at all.

`maxSurge` is read from the manifest, as an integer or a percentage (rounded up,
as Kubernetes does).

### Dimensions checked

Four, each against both the namespace ResourceQuota and the cluster's
allocatable capacity minus what is already committed:

| Dimension                    | Source                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| pods                         | `spec.replicas` per workload, against the namespace quota **and** the nodes' `status.allocatable.pods` |
| `requests.cpu`               | summed per pod across containers and init containers                                                   |
| `requests.memory`            | same                                                                                                   |
| `requests.ephemeral-storage` | same — file-service requests 64Mi per pod, so a second slot needs its own                              |

Pods are checked twice on purpose. A namespace quota with room to spare says
nothing about whether the nodes still have slots: the kubelet caps each node at
`status.allocatable.pods`, and a cluster can be full while the quota is not.
Both conditions must pass.

The ResourceQuota in the overlay declares `requests.ephemeral-storage` (8Gi),
derived from what the manifests actually request at the rollout peak — see the
comment in `shared/quota-patch.yaml`. It has to be declared: the preflight
reports an undeclared dimension `INCONCLUSIVE`, and that blocks a deploy, so
omitting it would make every release wait on a hand-patched cluster.
`scripts/ci/prod-blue-green-check.sh` fails if it is missing, zero or a
placeholder.

A node that does not report `status.allocatable.ephemeral-storage` or
`status.allocatable.pods` is treated as unknown rather than as having no room.

What it does **not** guarantee: per-node fragmentation, taints, affinity,
anti-affinity, topology spread, PVC scheduling, preemption, image pull time or
dynamic node pressure. It reasons about **requests**, which is what the
scheduler reserves — not about the disk or memory a pod will actually use at
runtime, which no preflight can predict. It is a conservative check on the
deterministic dimensions, not a scheduler. The rollout remains the second and
final barrier.

If the cluster does not report a dimension it prints `INCONCLUSIVE` and the
deploy stops. Verify by hand and re-run with
`NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY=1`.

### Capacity evidence (the deploy identity is namespaced)

Three of the four inputs — the nodes' allocatable capacity, and the Pods of
every namespace — are cluster-scoped reads. `nchat-prod-deployer` holds a Role
in `nchat-prod` and nothing cluster-scoped, so it is refused `kubectl get nodes`
and `kubectl get pods --all-namespaces`, and under that identity the preflight
reports `INCONCLUSIVE` on every cluster dimension.

Answering from `nchat-prod` alone is not the fix. The node these workloads share
sits at ~94% of its CPU requests and most of that belongs to other namespaces; a
namespace-only view would report room that is not there. Nor is widening the
Role: a capacity check is not a reason to give a deploy identity cluster-wide
read.

So collection is separated from evaluation. A context that **may** read those
resources — a cluster administrator, or a read-only identity kept for the
purpose — takes the snapshot; the deploy consumes it and consults the API only
for what it is already allowed to see.

```bash
# 1. as the trusted read-only context
make prod-capacity-evidence ARGS=/secure/path/capacity-evidence

# 2. as nchat-prod-deployer, within 15 minutes
NCHAT_PROD_CAPACITY_EVIDENCE_DIR=/secure/path/capacity-evidence \
NCHAT_PROD_RELEASE_SHA=<40-hex> \
NCHAT_PROD_TOPOLOGY_FILE=/secure/path/topology.env \
ARTIFACTS_DIR=./artifacts \
make prod-blue-green-deploy-release RELEASE_CHECKOUT=../nchat-release
```

The directory holds `node-allocatable.txt`, `cluster-requests.txt`,
`cluster-pods.txt` — the same lines the live collection produces —
`sha256sums.txt`, and a `metadata` record naming the schema, the collection
instant in UTC, the namespace it was collected for and the context that produced
it. It is a snapshot of other namespaces: keep it outside the repository and do
not commit it.

Leaving `NCHAT_PROD_CAPACITY_EVIDENCE_DIR` unset keeps the previous behaviour,
which is what a rehearsal cluster or an administrator running the deploy by hand
should use.

**In continuous delivery the collection is a job, not an operator step.**
`CD / Prepare Production` runs `capacity-evidence.sh` in its own `capacity`
job, on the `nchat-prod-capacity` runner with a read-only cluster-scoped
context of its own, and uploads the directory as a run artifact. The
`candidate` job downloads that artifact into its workspace and points
`NCHAT_PROD_CAPACITY_EVIDENCE_DIR` at it. Neither identity gains the other's
reach: the deployer still answers `no` to `get nodes` and to
`get pods --all-namespaces`, and the collector cannot read the production
kubeconfig.

The collection runs **after** the build, not beside it. The evidence is valid
for fifteen minutes and building eleven images takes longer than that, so
collecting first would hand the candidate job a snapshot `load_capacity_evidence`
then correctly refuses as stale — a fail-closed outcome, and a wasted release.
That ordering is also the whole TOCTOU story: the window between collection and
consumption is bounded by `NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS`, the
rollout is the second barrier for anything that moved inside it, and nothing
here pretends to eliminate a race that only a scheduler reservation could.

**What the evidence is trusted on.** The checksums detect a truncated or edited
file. They are **not** authenticity — anything that can write the directory can
write a matching `sha256sums.txt`. The evidence is believed because of where it
came from: a collection the operator ran, or later a controlled CI artifact
produced by a job with its own read-only credentials. Point the deploy only at a
directory you produced or received through such a channel. Schema, freshness and
the namespace binding narrow the window in which a stale or foreign snapshot is
accepted; they do not make an untrusted directory safe.

The gate stops the deploy — before the migration and before any `kubectl apply`
— when the evidence is absent, incomplete, empty, dated more than
`NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS` (900) ago or more than 60 seconds
in the future (the clock-skew allowance), collected for another namespace, of an
unknown schema, does not match its checksums, or reaches the deploy through a
symlink. `NCHAT_PROD_CAPACITY_EVIDENCE_MAX_AGE_SECONDS` itself must be a
non-negative decimal integer of at most 18 digits; anything else is refused as a
misconfiguration rather than reaching the comparison.

**A failed refresh withdraws what was there.** Re-collecting into a directory
that already holds evidence invalidates it before the collection starts, and the
new snapshot is only accepted once every file, the metadata and the checksums
are in place. So a refresh that fails — the cluster unreachable, the read
refused, a resource that came back empty — leaves that destination **unusable**
rather than leaving the previous snapshot standing. This is deliberate: a
collector that reports an error while the deploy would still read yesterday's
picture of the cluster is a failure an operator can walk straight past. Collect
again into the same directory and it is usable once more.

**Malformed is not the same as missing.** A file the collector cannot have
produced — a Pod line without its `phase|nodeName` delimiter, a node line
outside its four positional fields, a request line short of its resources
column, or a quantity that is negative, infinite, `NaN` or not a number at all —
ends the preflight as **unusable input** (exit 3), not `INCONCLUSIVE`. Negative
and non-finite quantities are refused wherever they appear, the candidate
manifest and the namespace quota included: they subtract from demand or add to
free space, so absorbing one as a zero would be a pass the cluster cannot
honour. `NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY=1` reaches exit 2
and nothing else: a dimension the cluster did not report is something an
operator can check by hand and acknowledge, a broken input is not. Sparse
Kubernetes is still valid: a Pod the scheduler has not bound has no nodeName,
and a container may declare no requests at all.

The node line is **positional** — `<cpu> <memory> <ephemeral-storage> <pods>`,
one space between each — and an empty position stays empty. A node that reports
no ephemeral-storage arrives as `8 32Gi  110`, which means storage unknown and a
ceiling of 110 pods; the two dimensions are answered separately and neither
value moves into the other's place. Trailing positions may be omitted instead of
left blank. `cpu` and `memory` are required; the other two, when empty, are
dimensions the cluster did not report and come back `INCONCLUSIVE`.

The candidate slot's own workloads stay a live namespaced read in both modes:
they are what the redeploy is priced against and must describe the cluster now,
not when the snapshot was taken.

---

## 8. Preview

There are four preview hosts — chat and console, for each slot — all behind
the `preview-allowlist` Traefik
middleware restricted to `NCHAT_PROD_PREVIEW_ALLOW_CIDR`, both on the same TLS
certificate:

| Host                          | Reaches                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `<slot>.preview.<host>`       | the chat surface of that slot (`chat-service-<slot>`, `nchat-web-<slot>`, …)                                      |
| `admin-<slot>.preview.<host>` | the administrative console of that slot (`nchat-admin-web-<slot>`, `admin-service-<slot>`, `auth-service-<slot>`) |

The administrative preview exists because `admin-web` and `admin-service` are
part of every release, and the stable admin host serves the **active** slot by
definition — so without it a candidate console could only be checked after the
cutover, which is where regressions would then be discovered.

Both route to per-slot Services, so neither can promote anything, and neither
carries normal traffic: `<host>` and `admin.<host>` keep doing that against the
stable Services. The console's own authentication is untouched — there is no
bypass for validation.

Keycloak must list all four preview callbacks as additional valid redirect URIs
on the production client — the two administrative hosts as much as the two chat
ones, since the console signs in through the same provider.

To disable previews:

```bash
kubectl delete ingress -n nchat-prod \
  nchat-prod-preview-blue nchat-prod-preview-green \
  nchat-prod-preview-admin-blue nchat-prod-preview-admin-green
```

The candidate stays deployable and smoke-testable from inside the cluster.

---

## 9. Automated smoke

```bash
# a normal release candidate — the slot must carry no production traffic
make prod-blue-green-smoke ARGS="--target green"
```

`--baseline` is only for the first launch ("Why `--baseline` exists"). Using it
on a release candidate is refused, because by then the other slot is deployed.

Checks: the slot carries no production traffic; it carries exactly one release;
every Deployment is fully Ready; `/healthz` and `/readyz` on all nine workloads;
and the configuration keys whose absence silently disables whole features
(`VALKEY_WS_BROADCAST_ENABLED`, `FILE_UPLOADS_ENABLED`, `LIVEKIT_ENABLED`,
`FILE_MALWARE_SCANNER_ADDRESS`, `NCHAT_WEB_LIVEKIT_CONNECT_SRC`).

It fails if the candidate carries more than one release, and it **never prints
"smoke passed"**. Its verdict is:

```text
Automated smoke            : PASS
Release validated          : <sha>:<release id>
Authenticated release smoke: REQUIRED / NOT CONFIRMED BY THIS COMMAND
Cutover eligibility        : BLOCKED until the checklist above is recorded
```

The release it names is the commit **and** the sealed build, because a rebuild
of the same commit is a different release ("Identifying a release"). Copy the
whole value into the evidence the cutover asks for.

---

## 10. Authenticated smoke (manual, required)

Not automated and not claimed to be: a shell against an in-cluster Service
cannot sign in through Keycloak, watch a message arrive for a second user,
upload past authorization, place a call, or reload a session.

Two accounts, two browser profiles, against the preview hosts — the chat surface
on `<slot>.preview.<host>` and the console on `admin-<slot>.preview.<host>`.
Record every result in the release ticket; unrecorded counts as failed.

The administrative checks are read-only by design: load the console, sign in,
render the overview, open one listing. Never use an administrative mutation as a
smoke. The command prints
the full checklist — sign-in, session across reload, sidebar, DM, cross-account
message delivery, WebSocket (not polling), reaction, public/private channel,
authorization refusal for a non-member, group, presence, upload/download/preview,
EICAR rejection, search, call, screen share, logout.

---

## 11. Cutover

```bash
NCHAT_PROD_SMOKE_CONFIRMED=green:<sha>:<release id> \
  NCHAT_PROD_RELEASE_MANIFEST_DIR=/secure/path/release-manifest \
  make prod-blue-green-cutover ARGS="--target green"
```

`smoke.sh` prints both values at the end of a passing run; copy them from there
rather than assembling them by hand. `NCHAT_PROD_RELEASE_MANIFEST_DIR` is the
directory holding the `release-manifest.json` and `release-manifest.sha256` of
the release being promoted, and it is **required** — there is deliberately no
mode that falls back to the commit alone, because that is the mode this gate
exists to remove.

The target is **named, never derived**. Deriving it from the current state makes
a repeat run reverse the previous one instead of confirming it.

Gates, all before any mutation:

1. context and namespace;
2. the target is fully Ready;
3. the target carries exactly one release — one commit _and_ one release id.
   Ready is not enough: a deploy that failed part-way leaves untouched workloads
   Ready on the previous release;
4. the supplied manifest verifies against its own seal and satisfies the release
   contract, and the release id derived from it matches the one the slot is
   actually running;
5. the smoke evidence matches `<slot>:<sha>:<release id>` for that slot,
   recomputed at this moment.

Gate 4 is re-derived here rather than accepted from whoever invoked the command:
an identity that is typed, pasted or carried over from an earlier step can be
stale or edited, and only the manifest is evidence. Rebuild or redeploy the
candidate between the smoke and the promotion — even from the identical commit
— and gates 4 and 5 stop matching, so the smoke no longer covers what is on the
cluster and the promotion is refused.

If the target is already fully active it reports a no-op and changes nothing.

**The cutover is sequential, not atomic.** Kubernetes has no transaction across
nine Services. Each is patched and read back, and the run stops at the first
that does not take, leaving a described partial state rather than an assumed
complete one. The window is a few hundred milliseconds of two slots serving at
once — which the release contract already requires to be safe, since both run
against one database and one event bus.

The old slot keeps running. It is the rollback.

---

## 11b. Continuous delivery from GitHub Actions

Issue #933 split what used to be one dispatched workflow into three, because
the release has three phases and only two of them are decisions:

```text
CD / Prepare Production     automatic   builds and proves a candidate
Production / Cutover        manual      moves production traffic
Production / Rollback       manual      moves it back, during an incident
```

**Automate everything that prepares and proves a release; keep manual only the
decision to move traffic to it, and the decision to move it back.** Everything
below follows from that sentence.

The operator no longer types anything. There is no SHA to paste, no build run
id, no release id and no slot: all four are derived, and every one of them is
proved against the cluster before a Service is patched.

### The eligibility boundary

Both automatic flows start from one question, asked by
`.github/workflows/ci-eligibility.yml`:

```text
did `CI / Required` succeed for this exact commit?
```

and from nothing else. `CI / Required` is the aggregation job of `ci.yml`
(issue #931), so the verdict is read from **that job, by name**, through the
run's `.../jobs` payload — never from the CI run's own `conclusion`.

That distinction is the whole point. A run's conclusion is `failure` whenever
any job in it failed, `Quality / SonarQube` included, so a handler that trusted
it would turn the advisory Sonar Quality Gate back into a blocking one, through
the CD pipeline, which is the one place #931 says it must not reach.

```text
Quality / SonarQube = FAILED
CI / Required       = PASS
        -> the commit is eligible; the release proceeds
```

A scanner, token or upload failure is different and stays visible: it fails
`Quality / SonarQube` as its own red job, and it still does not reach this gate.
Nothing here is wrapped in `continue-on-error`.

The gate also binds the run to the commit. The run's workflow name, branch,
event, **attempt number** and head SHA must all be what the delivery expects,
so "a run passed" and "this commit is being deployed" cannot drift apart.

The attempt matters because a CI run is not immutable. `/runs/{id}` and
`/runs/{id}/jobs` answer for the _latest_ attempt, so a re-run started while an
earlier attempt's handler is still in flight would have that handler read a
verdict its own event never announced — deploying on a pass nobody's event
reported, or refusing a commit that did pass because the newer attempt is still
running. The eligibility job therefore reads the attempt-scoped endpoints,
`/runs/{id}/attempts/{n}` and `/attempts/{n}/jobs`, and the attempt number in
the payload is compared against the one the event carried. The checker runs from the
**default branch's** copy of `scripts/ci/check_ci_eligibility.py`, never from
the commit being judged: a commit may not supply the checker that decides
whether it is eligible.

### CD / Prepare Production

Triggered by a `CI` run completing for `main`. It ends with a candidate that is
Ready, carries no traffic, has been smoked, is proved to be running exactly the
release this run built, and with the stable Services proved untouched.

**It cannot promote.** There is no step in it that reaches `cutover.sh`,
`rollback.sh`, `switch_services_to_slot` or a Service patch, and the selector
invariant it ends on fails the run if anything moved a Service while it ran.

```text
CI run completed, head_branch = main, event = push
    |
    +-- eligibility            CI / Required for this exact SHA, or nothing happens
    |
    +-- build                  images.yml, require_main: true
    |     eleven images, once, identified by OCI digest
    |     release manifest sealed with a SHA-256 -> the release id
    |
    +-- capacity               runner: nchat-prod-capacity, read-only, cluster-wide
    |     capacity-evidence.sh -> uploaded as a run artifact
    |
    +-- candidate              runner: nchat-prod-deploy, namespaced
          validate the SHA, check it out, prove main reaches it
          download this run's sealed manifest
          pin the eleven digests the manifest seals
          derive the release id from the manifest seal
          download the capacity evidence
                |
                v
          prepare-slot.sh   snapshot the selectors, resolve active,
                            candidate = opposite(active), and then the
                            lifecycle gate:
                              reservation standing -> FAIL, release blocked
                              reservation expired  -> drain-old.sh, prove 0
                              no reservation       -> reuse directly
                |
                v
          deploy.sh   capacity gate, migrations, apply, rollout
          smoke.sh    candidate profile: isolation, one release, readiness
                |
                v
          stable selector invariant      diff the two readings
          candidate release identity     read from the cluster
                |
                v
          record_candidate_ready         the lifecycle record
          CANDIDATE READY                the step summary
```

Nothing is published as a success until both invariants have passed, and the
lifecycle record is written only after them: recording a candidate that has not
been proved is exactly the claim a later cutover must not be able to act on.

### The lifecycle record

Cutover can now happen hours after preparation, in a different workflow run, so
three facts need somewhere to live that a job output cannot provide: which
candidate was prepared and on what release, when the last cutover happened, and
which build run sealed the manifest.

They live in one ConfigMap, `nchat-release-state` in `nchat-prod`, written
whole and read whole by `scripts/deploy/nchat-prod/release-state.sh`:

| Key                      | What it records                                  |
| ------------------------ | ------------------------------------------------ |
| `schema`                 | `nchat-prod-release-state/v1`                    |
| `candidate_slot`         | the slot the last preparation validated          |
| `candidate_release`      | `<sha>:<release id>` it validated on that slot   |
| `candidate_ready_at`     | when preparation finished, RFC3339 UTC           |
| `prepare_run_id`         | the run whose artifact holds the sealed manifest |
| `active_slot`            | the slot the last traffic move left serving      |
| `cutover_at`             | when that move happened                          |
| `rollback_reserved_slot` | the slot being kept alive as the rollback        |
| `post_cutover_smoke`     | the release proved through the stable Services   |

**It is a claim, and never an authorisation.** Every consumer re-reads the
cluster and proves the claim against it — `require_slot_release_identity` for
the release, `collect_service_slots` for the selectors, `slot_ready` for
readiness — and a record that contradicts the cluster fails the operation
instead of deciding it. The record can make a permitted operation _refused_ (a
stale candidate, an unexpired retention window); it can never make a refused
one permitted. Deleting it blocks the pipeline; it does not open it.

`require_consistent_record` is where that stops being a slogan. Before any
lifecycle decision is taken, the record must satisfy its own invariants: every
key of the contract must be **present** (an empty value is a state, a missing
key is a record nobody finished writing), no key outside the contract may
appear, the schema must be the expected one, an `active_slot` it claims must be
the slot the selectors actually select, a `rollback_reserved_slot` it claims
must be the idle one, and the four candidate fields must be all set or all
empty. A record that fails any of them blocks the release and asks for
investigation — it is not quietly overridden by the cluster reading, because a
record that wrong was written by something that is not this pipeline, or by
something that died half-way, and neither is a state to reason forward from.

**Absent, empty and unreadable are three different answers.** Only the first is
a bootstrap:

| The read found                     | Meaning                        | Outcome       |
| ---------------------------------- | ------------------------------ | ------------- |
| no ConfigMap                       | the bootstrap never created it | see below     |
| a ConfigMap, valid                 | the recorded state             | validate, use |
| a ConfigMap with empty `data`      | something wrote a husk         | **refuse**    |
| a ConfigMap missing a contract key | a write that did not finish    | **refuse**    |
| a ConfigMap with an unexpected key | not written by this pipeline   | **refuse**    |
| the read failed                    | nothing is known               | **refuse**    |

The distinction is made with `kubectl get --ignore-not-found`, which exits 0
and prints nothing for a missing object while keeping its non-zero exit for
every other failure — no context, no credential, no API, no permission. It is
not a match against the text of an error message. Because an existing
ConfigMap with empty `data` renders identically to a missing one, a second
`-o name` read separates those two, and a failure of _that_ read is a refusal
as well rather than a vote for absence.

This matters most in the one case it was getting wrong: a transient read error
used to arrive as an empty record, which read as "no rollback is reserved" —
and from there the next release would have drained the slot that was the way
back.

#### Who creates the record, and who may write it (issue #1000)

The record is **created once, by an administrator**, and from then on only
**replaced** by `nchat-prod-deployer`. The deploy identity holds exactly this on
ConfigMaps, and nothing else:

| Request                                        | `nchat-prod-deployer` |
| ---------------------------------------------- | --------------------- |
| `get`/`list`/`watch` any ConfigMap             | yes (unchanged)       |
| `get`, `patch`, `update` `nchat-release-state` | yes                   |
| `create` any ConfigMap                         | **no**                |
| `delete` any ConfigMap                         | **no**                |
| `patch`/`update` any other ConfigMap           | **no**                |

`create` cannot be narrowed to one name — RBAC `resourceNames` never match a
create — so granting it would mean every ConfigMap in the namespace. Hence the
split, and it is a split between identities:

- **Administrative provisioning**, as a cluster administrator: the deployer's
  RBAC (`infra/k8s/bootstrap/nchat-prod`) and the empty record
  (`bootstrap-release-state.sh`). The script refuses the `nchat-prod-deployer`
  context, and asks the API server `kubectl auth can-i create configmaps`
  before it confirms anything: an identity that cannot create is refused there.
  It is safe to re-run: an absent record is created with every key empty, a
  valid one is **left exactly as it is**, and an invalid one or a failed read
  stops it without writing — an invalid record is for a person to investigate,
  never to reset.
- **Everything else runs as `nchat-prod-deployer`**, `bootstrap.sh` included.
  None of it creates the record. `bootstrap.sh` checks, before it applies
  anything, that the record exists, can be read and is structurally valid, and
  stops with a pointer to `bootstrap-release-state.sh` when it does not.

Every lifecycle transition writes with **one** JSON Patch replacing the whole
`data` of the existing object. It needs `patch` on that one name, replaces every
key at once, and fails `NotFound` rather than creating a missing record; a
transition that finds no record refuses and names the administrative command.

The deployer's ServiceAccount, Role and RoleBinding live in
`infra/k8s/bootstrap/nchat-prod`. Nothing a release renders includes them or
the record (`make prod-bootstrap-rbac-test` checks both, and that the Role is
the production baseline plus the rule above and the scale rule below). They are
applied by a cluster administrator, never by CD.

**Order, for a new namespace.** Steps 1 and 2 are the administrator's; only
then does anything run as the deployer:

```bash
# 1. administrator: the deployer's RBAC — review exactly what changes, then apply
kubectl diff  -k infra/k8s/bootstrap/nchat-prod
kubectl apply -k infra/k8s/bootstrap/nchat-prod

# 2. administrator: the lifecycle record, created only if it is absent
NCHAT_PROD_CONTEXT=<administrator context> \
  scripts/deploy/nchat-prod/bootstrap-release-state.sh

# 3. only now, as nchat-prod-deployer: section 4, `make prod-blue-green-bootstrap`
```

**For the production namespace as it exists today**, steps 1 and 2 are the
migration required before the next `CD / Prepare Production`. Afterwards,
prove the matrix above:

```bash
SA=system:serviceaccount:nchat-prod:nchat-prod-deployer
kubectl auth can-i patch  configmap/nchat-release-state -n nchat-prod --as=$SA  # yes
kubectl auth can-i update configmap/nchat-release-state -n nchat-prod --as=$SA  # yes
kubectl auth can-i create configmaps                    -n nchat-prod --as=$SA  # no
kubectl auth can-i delete configmap/nchat-release-state -n nchat-prod --as=$SA  # no
kubectl auth can-i patch  configmap/nchat-config        -n nchat-prod --as=$SA  # no
```

The `kubectl diff` in step 1 must show one added rule and nothing else.

#### Retiring a slot needs the scale subresource (issue #1108)

`drain-old.sh` — run by hand, or by `prepare-slot.sh` when CD retires an
expired rollback reservation — scales the slot with `kubectl scale
--replicas=0`. That request does not write the Deployment: kubectl reads it and
then sends `PATCH deployments/<name>/scale`, or `GET` + `PUT` on the same
subresource when a precondition such as `--current-replicas` is given. RBAC
authorizes `deployments/scale` separately from `deployments`, so the deployer
holds `get`, `patch` and `update` on it for the twenty Blue/Green application
Deployments by name, and nothing else:

| Request                                                          | `nchat-prod-deployer` |
| ---------------------------------------------------------------- | --------------------- |
| `get`/`patch`/`update` `deployments/scale` of `<service>-<slot>` | yes                   |
| the same on `clamav`, `upload-guard` or any other Deployment     | **no**                |
| `create`/`delete`/`list` `deployments/scale`                     | **no**                |
| `statefulsets/scale` (PostgreSQL, Valkey, SeaweedFS)             | **no**                |

`make prod-bootstrap-rbac-test` holds the names to exactly the Deployments the
slot overlays render, so a service added to a slot without this grant fails CI
instead of the next drain. After the administrator applies step 1:

```bash
SA=system:serviceaccount:nchat-prod:nchat-prod-deployer
kubectl auth can-i patch  deployment/nchat-web-green --subresource=scale -n nchat-prod --as=$SA  # yes
kubectl auth can-i update deployment/nchat-web-blue  --subresource=scale -n nchat-prod --as=$SA  # yes
kubectl auth can-i patch  deployment/clamav          --subresource=scale -n nchat-prod --as=$SA  # no
kubectl auth can-i patch  statefulset/postgres       --subresource=scale -n nchat-prod --as=$SA  # no
kubectl auth can-i create deployments                --subresource=scale -n nchat-prod --as=$SA  # no
```

The cluster stays the source of truth for **where production is**. The active
slot is always `resolve_active_slot(collect_service_slots())`, never
`active_slot` from the record — which is why a rollback needs no special
handling in the next release: the selectors say what is live, and the record's
claim about it is only ever cross-checked.

### Production / Cutover

`workflow_dispatch`, no inputs. The operator clicks **Run workflow**.

```text
Run workflow (no inputs)
    |
    +-- refuse a dispatch from outside refs/heads/main
    +-- checkout main at full depth
    |
    +-- cutover-preflight.sh
    |     read the lifecycle record whole
    |     require a complete candidate: slot, <sha>:<id>, run id, timestamp
    |     require it to be recent  (NCHAT_PROD_CANDIDATE_MAX_AGE_SECONDS)
    |     snapshot and classify the stable selectors against the target
    |     require the slot Ready
    |     require the cluster to be carrying exactly the recorded release
    |     -> candidate, release_sha, release_id, prepare_run_id, rollback_target
    |
    +-- prove main still reaches the release SHA
    +-- download the sealed manifest of prepare_run_id
    |
    +-- cutover.sh --target <candidate>        the one mutation
    |
    +-- record the selectors after      read-only, even on a failed promotion
    +-- prove total convergence         all_services_on_slot
    +-- prove the promoted release      require_slot_release_identity
    +-- record_cutover                  reserve the demoted slot
    +-- record-traffic-smoke.sh        post-traffic smoke, result recorded
    +-- summary
```

**Every derived value is proved, not believed.** The record says which
candidate; the cluster says what is actually on that slot, and they must agree
before anything is patched. The `prepare_run_id` cannot point anywhere useful
either: a manifest from another run seals a different release id, and
`cutover.sh` recomputes that id from the seal and compares it against what the
slot is running.

**The target is explicit to the script and is never recalculated.** A retry
after a partial cutover converges on the same slot rather than inverting to the
opposite of whatever now looks active — the bug that would send production back
to the release it had just left. `web -> green, auth -> green, chat -> blue`,
re-run with target `green`, converges on green.

**The rollback slot is `opposite_slot(target)`**, resolved in the preflight from
the authorised target and never read back from the selectors: once the namespace
has converged they name the target itself, which is the one slot a rollback can
never go to.

**`record_cutover` runs before the post-cutover smoke.** The traffic has moved
and the demoted slot is the rollback from that moment, whether or not the smoke
passes — and a failing smoke is exactly when the reservation matters most.

**A failing post-cutover smoke fails the run and nothing else.** There is no
automatic rollback: one failing probe is not a reason for a second unattended
traffic move. The previous slot is still running, the evidence is in the
summary, and `Production / Rollback` is one click away with a reason recorded.

**The post-cutover smoke is a different command, not a flag.** `smoke.sh`
validates a _candidate_ and its central assertion is that the slot carries no
production traffic; that assertion is why it is trustworthy, and it is exactly
false after a cutover. Adding `--isolated=false` to it would put the one gate
that keeps a candidate smoke honest one argument away from being off. So
`stable-smoke.sh` inverts the rule instead: it requires the target to be what
every stable Service selects, and reaches the workloads the way production does
— through the stable Service names, not `<service>-<slot>`.

### Production / Rollback

`workflow_dispatch`, two required inputs. Completes issue #801.

```text
target_slot   blue | green      required, and never derived
reason        free text         required, recorded in the summary
```

Independent of the release pipeline by construction: it shares no job, no output
and no artifact with the other two, so a broken release pipeline — very often
why a rollback is needed — cannot take the rollback down with it.

```text
Run workflow (target_slot, reason)
    |
    +-- validate: ref is main, slot is blue|green, reason is one line of
    |   at most 200 printable characters
    +-- checkout main at full depth
    |
    +-- rollback-preflight.sh --target <slot>
    |     classify the selectors against the target
    |     require the target Ready and carrying one consistent release
    |     read the release currently in front of it
    |
    +-- rollback-schema-gate.sh <target sha> <current sha>
    |     every migration added between the two must be expand-only
    |
    +-- rollback.sh --target <slot> "<reason>"     the one mutation
    |
    +-- record the selectors after
    +-- prove total convergence; mixed state FAILS
    +-- record_rollback
    +-- record-traffic-smoke.sh        post-rollback smoke, result recorded
    +-- summary: from, to, reason, release, schema, selectors, smoke
```

**The target is the operator's and is never derived.** That is the one place
this deliberately differs from the cutover, and it is not an oversight: a
rollback runs under pressure and may be run twice, and a destination computed
from the state it is about to change would send production, on the second run,
back to the release it had just been rescued from. Named, a second run
converges. A partial rollback is finished by running this again with the **same**
target, never by choosing the other one.

**No build, no migration, no `migrate down`.** Rolling back an application is a
selector change; rolling back a database is not. The release contract —
migrations stay compatible with the previous slot — is what makes the first
possible without the second, and `rollback-schema-gate.sh` is where that
contract is checked before traffic moves. See section 14.

**Both inputs are untrusted.** `target_slot` is a `choice` input, but a choice
is a form affordance and not an enforcement boundary — the API accepts any
string for it — so it is matched against the allowlist in the workflow as well,
and `require_target_slot` matches it again inside every script. `reason` is
never executed, never interpolated into a command line, and never written into
a GitHub command file: it reaches `rollback.sh` as a quoted argument, and it is
constrained to one line of printable ASCII so that it cannot forge rows in the
step summary an incident review reads.

### The authenticated smoke, and who records it

`cutover.sh` will not promote without `NCHAT_PROD_SMOKE_CONFIRMED`, and the
workflow supplies it. That is not the workflow vouching for section 10: no
shell against an in-cluster Service can sign in through Keycloak, watch a
message arrive for a second account or upload a file past authorization, and
nothing here claims to.

**The human action is the record.** Running `Production / Cutover` — and
approving it, where the environment requires an approval — is the statement
that the authenticated checklist of section 10 was performed and reviewed for
exactly the `candidate:release` the run prints. Starting the workflow without
having done it is the one failure nothing in this repository can catch, which
is why the preparation summary and the cutover preflight both print the
release identity before anything moves.

If the `production` environment has no required reviewers, the operator who
presses **Run workflow** is making that statement alone. That is a governance
setting, not a code one; decide it deliberately and write the decision down
beside the environment.

### One human action, or two

The `production` GitHub Environment stays on the cutover job. If the
organisation configures required reviewers on it, the operator performs two
actions — **Run workflow**, then **Approve** — and the workflow supports either
shape. Which is configured is an operational setting **on the environment**, by
design: an approval rule written into this repository would be editable by the
same change it gates, and nothing here tries to work around the policy.

`Production / Rollback` deliberately declares **no** environment. An approval
gate on an incident rollback is a delay measured in whoever is awake; the
boundary there is the production runner's pre-job guard, the `refs/heads/main`
check, and the repository write access that `workflow_dispatch` already
requires. If the organisation wants an approval on rollback too, add the
environment to that job — but record the trade in the incident procedure.

### Concurrency

Prepare, cutover, rollback and message sequence activation take one concurrency group,
`nchat-prod-release-mutation`, with `cancel-in-progress: false`. Candidate
preparation, cutover, rollback and the retirement that happens inside
preparation therefore cannot overlap: a candidate deployed underneath a cutover,
or a rollback racing a drain, is a namespace nobody can reason about afterwards.

**Where the group is declared matters.** Cutover and rollback take it at the
workflow root, because their one job _is_ the mutation. Preparation takes it on
the `candidate` job only: the three jobs before it — eligibility, the image
build and the read-only capacity collection — touch `nchat-prod` not at all and
take twenty minutes between them. Holding the production mutation lock across
them would queue an incident rollback behind an image build, which is precisely
what "rollback stays available" has to rule out.

`false` must be the boolean. The string `"false"` is truthy to the expression
evaluator, and it would cancel exactly the run that is holding a half-finished
mutation.

A rollback waits for the lock like everything else. "Available during an
incident" means the workflow is independent and always dispatchable, not that it
may patch selectors while another run is patching them.

`CD / Develop` uses a separate group, `nchat-dev-delivery`, and the nchat-dev
deploy keeps its own `nchat-dev-deploy`. The two environments share no lock.

### What the workflows prove, and how it is enforced

`scripts/ci/check_cd_workflows.py` enforces all six structurally,
and as a closed allowlist rather than a search for dangerous commands: every
job, step, command, env binding and ordering each file may contain is written
out there, and anything else is refused for not being in the contract.

So a promotion added to `CD / Prepare Production` is refused for the same reason
`echo hello` is, however it is spelled — `bash cutover.sh`, `env bash
cutover.sh`, a wrapper, a hand-written `kubectl patch service`,
`switch_services_to_slot` — and a fourth job is refused whatever it is called.

The contract also holds the separations themselves: `cutover.sh` appears in
exactly one step of one job of one workflow, `rollback.sh` in exactly one step
of one job of another, and `drain-old.sh` in neither — retirement happens inside
`prepare-slot.sh`, under the lifecycle preconditions, and never as a workflow
step of its own. Only the cutover job may declare `environment:`. A migration, a
build, a DNS call and a write permission are refused everywhere.

`scripts/ci/test_check_cd_workflows.py` is the other half: it breaks
one invariant at a time in the real files and requires a refusal, so a contract
that passed because it was not looking is visible as a suite in which nothing
was refused.

| Evidence                     | Where it comes from                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| eligibility                  | `CI / Required` of the CI run, by job name                                            |
| release SHA                  | that run's `head_sha`, re-proved reachable from `main`                                |
| sealed release id            | the SHA-256 the release manifest was sealed with                                      |
| capacity                     | a read-only collection, validated on schema, freshness, namespace, checksums and path |
| lifecycle disposition        | `candidate_slot_disposition` of the record and the cluster                            |
| retirement, when it happened | `drain-old.sh`, then `require_slot_scaled_to_zero`                                    |
| stable selectors, before     | `collect_service_slots`, in the step that resolves the slot                           |
| migrations, rollout          | `deploy.sh`, each fail-closed                                                         |
| candidate smoke              | `smoke.sh` — isolation, one consistent release, readiness                             |
| stable selectors, after      | `collect_service_slots` again; `diff` fails the run                                   |
| candidate release identity   | `slot_release_state`, compared to `<sha>:<release id>`                                |
| candidate ready evidence     | `record_candidate_ready`, written only after both invariants                          |
| cutover preflight            | `cutover-preflight.sh`, against the cluster                                           |
| the promotion                | `cutover.sh --target <candidate>`                                                     |
| convergence                  | `all_services_on_slot` against the named target — total or FAIL                       |
| promoted release             | `require_slot_release_identity`, once traffic has moved                               |
| rollback reservation         | `record_cutover`, before the post-cutover smoke                                       |
| post-cutover smoke           | `record-traffic-smoke.sh --after cutover`, recorded on pass                           |
| schema compatibility         | `rollback-schema-gate.sh` between the two release commits                             |
| the rollback                 | `rollback.sh --target <slot> "<reason>"`                                              |
| post-rollback smoke          | `record-traffic-smoke.sh --after rollback`, recorded on pass                          |

**A difference is never repaired.** The invariant steps exist to detect that
something changed underneath a run; putting a selector back, or accepting
whatever a slot happens to carry, would destroy the only record of it happening.
Treat a failure at any of them as an incident, not as a deploy to retry.

**The after-state is recorded even when a mutation fails**, in both manual
workflows. A cutover or rollback that stops part-way is the run whose
after-state matters most and the run an asserting step would never reach, so
recording and judging are two steps: the recording is read-only and runs when
the mutation actually ran; the judgement is an ordinary step that stays skipped
when the mutation failed, so no success is ever claimed for one.

"When the mutation actually ran" is an allowlist of two conclusions, and it has
to be spelled as one:

| The mutation step ended             | after-state recorded |
| ----------------------------------- | -------------------- |
| `success`                           | yes                  |
| `failure`                           | yes                  |
| `skipped` (a step before it failed) | no                   |
| the run was cancelled               | no                   |

Naming any status function in an `if:` stops Actions inserting the implicit
`success()`, so anything looser runs the step on a run that mutated nothing.
`steps.<id>.conclusion != ''` is the specific trap: a skipped step reports
`skipped`, which is not the empty string.

### Variables and permissions

The candidate job declares **no** environment: an approval there would gate a
phase with nothing to approve, and would pull the production environment's
secrets into a job that moves no traffic. Its variables must therefore be
**repository or organisation** variables, never environment-scoped:

| Variable                                | Used by            | Absent means                                                   |
| --------------------------------------- | ------------------ | -------------------------------------------------------------- |
| `NCHAT_PROD_TOPOLOGY_FILE`              | candidate          | the deploy is refused for carrying `REPLACE_ME_*` placeholders |
| `NCHAT_PROD_ROLLBACK_RETENTION_SECONDS` | candidate, cutover | the documented default, 1800s                                  |
| `NCHAT_PROD_CANDIDATE_MAX_AGE_SECONDS`  | cutover            | the documented default, 86400s                                 |

`NCHAT_PROD_CAPACITY_EVIDENCE_DIR` is no longer a variable in CD: the candidate
job points it at the artifact the capacity job produced.

Every job holds the minimum. `contents: read` everywhere; `actions: read` only
where a run's artifacts are read; `packages: write` only in the build, which is
the only job that pushes an image. No job holds `id-token: write` — nothing here
federates to anything. Every third-party action is pinned by commit SHA, and
every production checkout sets `persist-credentials: false`.

### The runner refuses everything else — the pre-job guard

`runs-on: [self-hosted, linux, x64, nchat-prod-deploy]` is routing. The label is
public, this repository is public, and any workflow committed to any branch can
ask for it. A job that reaches its first step on that runner is already running
as `nchat-prod-runner`, the one identity on `srv-apps-01` that can read the
least-privilege production kubeconfig. The workflow's own `refs/heads/main`
check lives in a file that same author could edit, so it is defence in depth,
not the boundary.

The boundary is host-side and outside the repository's reach:
`scripts/deploy/nchat-prod/runner-job-guard.sh`, installed as a root-owned copy
and wired to `ACTIONS_RUNNER_HOOK_JOB_STARTED`. The runner executes it before
the first step of every job it accepts, and a non-zero exit ends the job there.

`GITHUB_REPOSITORY` must be `nicrepository/nchat`, and then the job's workflow
must be one of exactly three authorised contexts, matched as a whole — the
workflow file, the ref it was read from, and the event, together:

| Workflow                        | `GITHUB_REF`         | `GITHUB_EVENT_NAME` |
| ------------------------------- | -------------------- | ------------------- |
| `cd-prepare-production.yml`     | `refs/heads/develop` | `workflow_run`      |
| `cutover-nchat-prod.yml`        | `refs/heads/main`    | `workflow_dispatch` |
| `rollback-nchat-prod.yml`       | `refs/heads/main`    | `workflow_dispatch` |
| `activate-message-sequence.yml` | `refs/heads/main`    | `workflow_dispatch` |

Matched as a whole, not as three independent allowlists: preparation is the
only workflow that may run from `develop` and the only one that may run without
a dispatch, so a cutover started by a `workflow_run`, or a rollback from
`develop`, is refused even though every individual value appears somewhere in
the table.

So a pull request, another workflow file, another event, a fork, a crossed
combination and an empty environment are all the same outcome: no step runs.

**Why preparation is authorised from `develop`.** A `workflow_run` handler
always executes the copy of its own YAML that is on the repository's default
branch, which here is `develop`; GitHub offers no way to run it from `main`,
and the alternative — an operator pasting a SHA into a dispatch — is exactly
the manual step issue #933 removes. The concession is bounded: the scripts that
workflow runs come from the release commit it checks out, which is on `main`
and has passed `CI / Required`, and preparation moves no traffic at all. The
two workflows that patch a stable Service selector are both
`workflow_dispatch`, both from `main`, and nothing else is authorised to.

**The capacity collector runs on a different runner.** `nchat-prod-capacity` is
a separate label for a separate identity, and it needs its own copy of this
hook authorising the preparation context and nothing else. It must **not** be
able to read the production kubeconfig, and the production runner must not hold
the collector's cluster-wide read-only context: the whole point of issue #714 is
that neither identity has the other's reach.
The refusal names the variable that disagreed and never its value, because the
value is a string an untrusted workflow chose and the line is read out of a
system log.

**The copy must not live where the runner can write.** The checkout, `_work`
and `/home/nchat-prod-runner` are all rewritable by the job the guard exists to
judge; pointing the hook at any of them would let a job disable its own gate.

#### Installing it

Run on `srv-apps-01`, from a checkout of the reviewed commit, after merge.

```bash
# 1. a root-owned directory outside anything the runner can write
sudo install -d -o root -g root -m 0755 /usr/local/libexec/nchat-prod

# 2. the guard itself, read-and-execute only
sudo install -o root -g root -m 0555 \
  scripts/deploy/nchat-prod/runner-job-guard.sh \
  /usr/local/libexec/nchat-prod/runner-job-guard.sh

# 3. the installation gates. Every one of them refuses by exiting non-zero,
#    and PASS is printed only after the condition has actually been proved.
sudo bash <<'VERIFY'
set -euo pipefail
SOURCE=scripts/deploy/nchat-prod/runner-job-guard.sh
GUARD_DIR=/usr/local/libexec/nchat-prod
GUARD="$GUARD_DIR/runner-job-guard.sh"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# byte for byte the reviewed file, not merely two hashes printed side by side
cmp --silent "$SOURCE" "$GUARD" ||
  fail 'the installed guard differs from the reviewed guard'

# a real file, owned by root, in a directory owned by root
[ -f "$GUARD" ] && [ ! -L "$GUARD" ] || fail 'the installed guard is not a regular file'
[ "$(stat -c '%U:%G' "$GUARD")" = root:root ] || fail 'the installed guard is not root:root'
[ "$(stat -c '%U:%G' "$GUARD_DIR")" = root:root ] || fail "$GUARD_DIR is not root:root"

# Asked as the runner itself, because that is the identity that must be
# refused, and asked as the positive question `test ! -w`: not writable is the
# only answer that returns 0, so a writable path and a runuser that could not
# answer at all -- unknown user, no privilege, no runuser -- are both failures.
runuser -u nchat-prod-runner -- test '!' -w "$GUARD" ||
  fail 'could not prove that nchat-prod-runner cannot rewrite its own guard'
runuser -u nchat-prod-runner -- test '!' -w "$GUARD_DIR" ||
  fail 'could not prove that nchat-prod-runner cannot replace its own guard'

echo "PASS: $GUARD is the reviewed file, root-owned, and not writable by nchat-prod-runner"
VERIFY

# 4. its own drop-in. 10-kubernetes.conf is not touched.
sudo tee /etc/systemd/system/actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service.d/20-job-guard.conf >/dev/null <<'CONF'
[Service]
Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/libexec/nchat-prod/runner-job-guard.sh
CONF
sudo chmod 0644 /etc/systemd/system/actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service.d/20-job-guard.conf

# 5. reload, and restart only the production runner
sudo systemctl daemon-reload
sudo systemctl restart actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service

# 6. the service gates, on the exact unit and nothing else. Non-zero on any
#    failure, and no value is printed -- only the name it was matched against.
sudo bash <<'VERIFY'
set -euo pipefail
GUARD=/usr/local/libexec/nchat-prod/runner-job-guard.sh
UNIT=actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service
UNIT_DIR="/etc/systemd/system/$UNIT.d"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

grep -qxF "Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=$GUARD" "$UNIT_DIR/20-job-guard.conf" ||
  fail '20-job-guard.conf does not point the hook at the installed guard'
[ -f "$UNIT_DIR/10-kubernetes.conf" ] || fail '10-kubernetes.conf is no longer there'
systemctl is-active --quiet "$UNIT" || fail "$UNIT is not active"
systemctl show -p Environment --value "$UNIT" | tr ' ' '\n' |
  grep -qxF "ACTIONS_RUNNER_HOOK_JOB_STARTED=$GUARD" ||
  fail "$UNIT is not carrying the hook"

echo "PASS: $UNIT is active and runs the guard before every job"
VERIFY
```

Always the full unit name, never a wildcard: `srv-apps-01` also runs the
nchat-dev, GitLab and other runners, and none of them is in scope here. Nothing
above reads or prints the kubeconfig, and no other unit's drop-ins, permissions
or Kubernetes RBAC are modified.

#### Proving it refuses — negative evidence

`cutover-nchat-prod.yml` exists on `develop` as well as on `main` and is
`workflow_dispatch`, so the refusal can be observed without inventing a
workflow for it.

Dispatch **Production / Cutover** from the `develop` ref. It takes no inputs,
so nothing but the guard can be what refused it: the workflow's own
`refs/heads/main` check is its first step, and a refused job never reaches a
first step.

PASS requires all three:

- the `candidate` job ends failed with **no step executed** — the run page
  shows the job's steps never started, so "Validate the release request" did not
  run and nothing was checked out;
- the host log carries the refusal and names only the variable:

  ```bash
  sudo journalctl -u actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service \
    --since '-15 min' | grep 'runner job guard'
  # runner job guard: DENY, GITHUB_WORKFLOW_REF is not an authorised production release context.
  ```

- `make prod-blue-green-status` is unchanged.

A run that reached its first step and was stopped by the workflow's own
`refs/heads/main` check is a **fail** of this procedure, not a pass: the hook is
the gate being evidenced, and that check is the layer behind it.

#### Proving it allows — positive evidence

Before the guard's commit reaches `main`, the offline suite is the evidence:

```bash
make prod-runner-guard-test
```

It drives the guard through the authorised context and thirty-odd refusals —
absent, empty, look-alike, and metacharacter-carrying values among them — and
runs in `pnpm run ci`.

Once this commit is on `main`, the first legitimate dispatch from `main` is the
live positive: the `candidate` job starts its steps normally. The guard has no
opinion beyond that point; the release SHA, the sealed manifest and the
candidate's own gates remain as described above, and the cutover job still
starts only once a reviewer approves the run.

#### Rollback

```bash
# Keep the evidence first, if a refusal is what is being investigated. An
# empty file is a legitimate answer -- there may have been no refusal -- so
# only grep's "no match" (exit 1) is accepted; a journalctl that could not
# read the log, a grep error, or a tee that could not write all fail the
# collection instead of leaving an empty file that looks like evidence.
sudo bash <<'EVIDENCE'
set -uo pipefail
EVIDENCE_FILE=/secure/path/job-guard-denials.txt
UNIT=actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service

journalctl -u "$UNIT" --since '-1 day' |
  { grep 'runner job guard' || [ "$?" -eq 1 ]; } |
  tee "$EVIDENCE_FILE" >/dev/null || {
  echo 'FAIL: the denial evidence could not be collected' >&2
  exit 1
}

echo "PASS: refusals up to now are in $EVIDENCE_FILE (empty if there were none)"
EVIDENCE

sudo rm -f /etc/systemd/system/actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service.d/20-job-guard.conf
sudo systemctl daemon-reload
sudo systemctl restart actions.runner.nicrepository-nchat.srv-apps-01-nchat-prod.service
```

That is the whole rollback: one file, one unit. `10-kubernetes.conf`, the
kubeconfig, the `nchat-prod-deployer` RBAC and every other runner are untouched
by both directions, and the guard reads four environment variables and writes
nothing — there is no state, no cluster object and no data it can leave behind.
Removing it restores exactly the exposure this section exists to close, so treat
a rollback as an open security finding, not a fix.

---

## 12. Mixed state

```bash
make prod-blue-green-status
```

prints every Service with its own state and exits non-zero:

```text
web          -> green
auth         -> green
chat         -> blue        ← not converged
file         -> MISSING     ← the Service does not exist
search       -> UNSET       ← no release-slot selector
```

`MISSING`, `UNSET` and an unrecognised selector are three different problems and
none of them is "mixed". Converge by naming the destination:

```bash
NCHAT_PROD_SMOKE_CONFIRMED=green:<sha>:<release id> \
  NCHAT_PROD_RELEASE_MANIFEST_DIR=/secure/path/release-manifest \
  make prod-blue-green-cutover ARGS="--target green"
# or
make prod-blue-green-rollback ARGS="--target blue 'partial cutover'"
```

Re-running with the same target continues converging to that target.

---

## 13. Observation window and the rollback reservation

After a cutover the correct state is **not** "new slot active, old slot
drained". It is:

```text
green = ACTIVE
blue  = ROLLBACK RESERVED
```

and blue stays that way until the next release is prepared. That is what makes
rollback a selector change for the whole period between two releases, which is
the entire reason for running two slots.

`Production / Cutover` records the reservation itself, in the lifecycle record,
before it runs the post-cutover smoke — so the reservation exists even when
that smoke fails, which is when it matters most. Nothing drains anything at
cutover time, and there is no third manual button to press.

### The retention window

The next `CD / Prepare Production` is what retires the reservation, and only
after a minimum period since the cutover:

```text
NCHAT_PROD_ROLLBACK_RETENTION_SECONDS    default 1800 (30 minutes)
```

Set it as a repository or organisation variable. The initial operational value
recommended by issue #933 is **30 to 60 minutes**, to be tuned by the team
against how quickly a regression actually surfaces in the signals below; the
default is documented rather than hidden, and any value that is not a
non-negative decimal integer of at most 18 digits is refused as a
misconfiguration rather than silently replaced.

If the next release arrives before the window has elapsed:

```text
CD / Prepare Production = FAILED
  slot blue is reserved as the rollback for the release now on green
  slot reserved for rollback 900s longer: the last cutover was 900s ago
  and the retention window is 1800s
```

That is the intended outcome. Re-run the workflow once the window has passed.
The reservation is never silently overwritten: overwriting it is how a
Blue/Green namespace ends up with no way back from what is currently serving.

### What is watched during the window

Minimum 30–60 minutes of active observation; several hours for the first
general release. Watch:

- HTTP 5xx and latency at the edge, per slot;
- login failures and OIDC callback errors;
- WebSocket connects and reconnect rate;
- message delivery between two accounts;
- upload and download;
- ClamAV scan outcomes;
- worker progress and lease churn;
- LiveKit token issuance and call setup;
- pod restart counts, readiness flapping, CPU/memory.

Slots are distinguishable by the label `nchat.io/release-slot` on every pod:

```bash
kubectl get pods -n nchat-prod -l nchat.io/release-slot=green -o wide
kubectl logs -n nchat-prod -l nchat.io/release-slot=green --all-containers --tail=200
```

**No automatic rollback is wired to any of these.** A single metric is not a
release verdict, and an unattended second traffic move during an incident is a
worse outcome than a human looking at the picture. The summaries carry the SHA,
the release id, the slot, the run and the cutover time so that a signal can be
correlated with the release that caused it; acting on it is
`Production / Rollback`, with a reason.

---

## 14. Rollback

**The workflow.** Actions → **Production / Rollback** → Run workflow, with the
target slot and a reason. This is the normal path; section 11b describes its
gates.

**By hand**, when GitHub Actions itself is unavailable:

```bash
make prod-blue-green-rollback ARGS="--target blue 'reason recorded in the log'"
```

No build, no image, no migration — the same ten selectors move back. The reason
is mandatory and is recorded.

The target is named for the same reason as cutover, and here the cost of getting
it wrong is higher: a rollback that derived its destination would, on a second
run, send production back to the release it had just been rescued from. Running
it twice is a no-op.

If the named target is not Ready the command **stops**. It never picks a
different slot: moving traffic onto a slot that cannot serve it turns one
incident into two.

**The rollback floor is #1218.** A target before it can turn a read position into a
mark-all when the request arrives without a known length, and ignores
`unread_epoch` in the same request. The scripts do not refuse such a target. It
needs explicit human approval and a recorded risk assessment: read section 16g
first.

The failed slot is left running for investigation, and no new reservation is
created on it — offering the slot that just caused an incident as a one-click
rollback target would offer a path straight back into it.

### Schema compatibility — checked before traffic moves

`scripts/deploy/nchat-prod/rollback-schema-gate.sh <target sha> <current sha>`
answers one narrow question: can the release on the target slot still serve
against the schema as it now stands?

It reuses `blue_green_incompatible_operation` from
`scripts/ci/blue-green-migration-gate.sh` — there is one definition in this
repository of "an operation that breaks the slot running the previous release",
and two would be one nobody maintains — and applies it to every up migration
added between the two release commits.

One deliberate asymmetry with the forward gate: a migration that declares
itself contract-phase,

```sql
-- nchat:blue-green contract-phase <why this is safe now>
```

is **accepted going forwards and refused going back**. The declaration means no
slot depends on the old shape any more, which is a statement about the future;
the slot a rollback targets is precisely one that does depend on it. The
pre-policy exceptions list is not honoured here either.

Each migration added between the two releases is judged on its own:

| The migration                                                | Rollback gate                                 |
| ------------------------------------------------------------ | --------------------------------------------- |
| **expand-only** — the scanner finds nothing destructive      | `[OK]`, passes on its own                     |
| destructive, and **attested** by exact key and exact SHA-256 | `[ATTESTED]`, passes                          |
| destructive, and not attested — contract-phase marker or not | **blocks**, with the operation and the reason |
| destructive, and only in the forward pre-policy exceptions   | **blocks**: that list is for going forwards   |
| missing from the checkout, or cannot be hashed               | **blocks**                                    |

**Rollback attestations** (issue #1008) live in
`scripts/ci/rollback-schema-attestations.txt`, one per line:

```text
<sha256> <domain>/<ordinal>_<name>.up.sql
```

The checksum is `sha256sum migrations/<domain>/<file> | cut -d ' ' -f 1`, the
value `scripts/db/migrate.sh` pins in `schema_migrations`, and a comment above
the entry records the review: what the migration takes away, why the release
before it still works, and what would make that stop being true. They exist
because the scanner is conservative on purpose — a CHECK constraint dropped and
re-added wider (`chat/000052`) looks exactly like one dropped for good — and a
person, in review, is the only one who can tell the two apart.

- It names **one exact file by its exact bytes**. No wildcard, no pattern, no
  second entry for the same key. Changing any byte of the migration invalidates
  it.
- It is not an operational bypass. There is no `--force`, no variable and no
  workflow input that skips the gate; the attestation arrives through a
  reviewed pull request like any other code, before anyone needs a rollback.
- A malformed or ambiguous policy stops the gate on **every** rollback, expand-
  only ones included, until it is fixed in review. An absent or unreadable
  policy attests nothing: expand-only rollbacks still pass, anything that
  would need an attestation blocks.
- **An applied migration is never edited** to add a marker or a note: the
  runner would refuse every environment that has already run it. The
  attestation is recorded beside it, never in it.
- It is not a contract-phase marker and does not replace one. The forward gate
  (`make migrations-check`) never reads this file.

**What it cannot see.** It reads the repository, not the database. It proves
what the releases _contained_; it cannot see a migration applied out of band, a
schema edited by hand, or a backfill run from a console. It is a necessary
condition for a safe application rollback and never a sufficient one.

When it refuses:

```text
ROLLBACK BLOCKED: the schema has moved past the release on the target slot.
```

Each blocking migration is listed with its operation and why no attestation
applied: not attested, a checksum mismatch (the file changed after review), or
a policy that could not be read. Nothing has been changed — the serving slot is
untouched and the target is still running. **Do not run a down migration to
make it pass, and do not write an attestation during an incident to get a
rollback through**: an attestation is a review of compatibility, and without
that proof the answer is to roll forward with a fix, or perform a deliberate
database recovery with the DBA present.

---

## 15. Rollback criteria

Roll back rather than fixing forward when any of these is observed and
attributable to the release:

- login broadly failing, or sessions not surviving the cutover;
- WebSocket handshake failing or clients not converging on the new slot;
- messages not delivered between accounts;
- uploads or downloads unavailable;
- a critical worker stopped or looping;
- authorization decisions wrong (a non-member reaching a private channel);
- calls not starting;
- any workload in CrashLoopBackOff;
- 5xx persistently elevated against the pre-cutover baseline;
- latency severely degraded;
- any sign of data inconsistency.

The project has no measured SLO baseline yet, so the numeric thresholds are
deliberately not invented here: record the pre-cutover rates during the
observation window and compare against those.

---

## 16. Retiring the old slot

**In continuous delivery this is not an operator action.** The next
`CD / Prepare Production` retires the reservation, immediately before it
reuses the slot, and only when every one of these holds:

1. the lifecycle record does not contradict the cluster or itself;
2. the retention window since `cutover_at` has elapsed;
3. every stable Service has converged on the active slot;
4. the active slot is fully Ready;
5. the active slot carries one consistent release;
6. **that exact release is recorded as having passed its post-traffic smoke**;
7. no stable Service still selects the slot being retired;
8. the slot being retired is not the active one.

Any of them failing blocks the release rather than the retirement: retiring the
old slot removes the fast way back from what is serving _now_, so an unhealthy,
mixed or unproved active slot is exactly when it must not happen.

**Condition 6 is the one that is easy to leave out.** Readiness and a
consistent release say the slot is _running_ something coherent; they say
nothing about whether it works. `record_cutover` writes the reservation before
the post-cutover smoke — deliberately, because the demoted slot is the rollback
from the moment traffic moves — so at that point nothing has been proved
through the stable Services yet. Without condition 6 a cutover whose smoke
failed would still have its rollback retired half an hour later, removing the
way back from precisely the release that did not pass. The evidence names the
release, not a slot, so an active slot redeployed after being smoked stops
matching it.

### When a post-traffic smoke failed

The workflow failed and nothing was recorded, so the lifecycle is blocked: the
next release refuses to retire the rollback and says so, naming the command
below. That is the intended state — investigate it, do not route around it.

Three ways out, in order of preference:

1. **Roll back.** `Production / Rollback` clears the record's smoke evidence
   and creates no reservation, so the lifecycle is no longer waiting on it.
2. **Roll forward.** A new release cuts over and records its own smoke.
3. **Fix in place**, when the fault was outside the release — a dependency, a
   certificate, a configuration entry. Re-prove the slot and record it:

   ```bash
   make prod-blue-green-record-traffic-smoke ARGS="--target green --after cutover"
   ```

   It runs the same `stable-smoke.sh` and writes the record only if it passes.
   It moves no traffic and retires nothing, and it cannot make a failing smoke
   pass. Re-running it until it goes green is not a procedure; it is the thing
   the gate exists to stop. The drain itself is
   `drain-old.sh`, the same script an operator runs, and it is followed by
   `require_slot_scaled_to_zero`, which reads `.spec.replicas` of all ten
   Deployments back from the cluster rather than trusting the command's exit code.

**By hand**, for a rehearsal or when the pipeline is unavailable:

```bash
make prod-blue-green-drain-old ARGS="--target blue"
```

Refuses to scale down the slot serving traffic, and refuses while the active
slot is not fully Ready.

Scaling to zero rather than deleting is what makes WebSockets close through the
application's own path. On SIGTERM every pod runs the same sequence, under **one
45-second budget** that all of it shares:

1. a 5-second window in which the pod keeps serving, while the cluster finishes
   removing it from its Services' endpoints;
2. the HTTP server stops accepting and finishes in-flight requests;
3. concurrently — not afterwards — any background worker stops taking new work
   and finishes what it holds;
4. whatever remains of the budget is what the pod gets for closing its hub
   connections, database pool and tracing exporter.

The budget is deliberately shorter than `terminationGracePeriodSeconds: 60`, so
the kubelet's SIGKILL is not what ends the sequence. Every wait inside it is
bounded: a worker or hub goroutine that will not return is reported and the
process still exits.

Clients reconnect to the stable host, which already points at the new slot.

For notification-service specifically, the outbox worker claims **one** row at a
time under a lease that outlives the send plus the write recording it, so a pod
stopping mid-delivery finalises the message it holds rather than leaving it for
the lease to expire and be re-sent. When a backlog exists it claims the next row
immediately rather than waiting for the next poll; when the queue is empty it
waits. Delivery remains at-least-once — SMTP offers nothing stronger.

**The Deployments remain**, at `replicas=0`, so the next candidate deploys into
the slot without recreating anything. Nothing here deletes a Deployment, a
Service or any other slot resource.

After this, rollback to the retired slot needs a redeploy — it is no longer
instant. That is the whole reason the retention window exists.

### After a rollback, the lifecycle is recalculated

```text
blue active -> cutover to green -> rollback to blue
```

leaves `blue = ACTIVE` and `green` under investigation, with **no** reservation
on green. The next preparation reads the stable Service selectors, finds blue
active, takes green as the candidate, sees no reservation standing against it
and reuses it directly.

Nothing assumes "the last promoted slot is still active", and nothing reads the
active slot out of the lifecycle record: `resolve_active_slot` of the current
selectors is the only answer, and a record that contradicts it blocks the
operation and asks for investigation rather than deciding it.

---

## 16b. Conversation notification levels (issue #136)

Granular per-conversation notification levels ship behind a **runtime capability
that is off in production**, because the writer and the readers cannot be
released together.

Two release slots share one database, and a slot from before #136 reads **any**
row of `chat.conversation_notification_prefs` as a mute. A row saying "mentions
and replies, not silenced" would therefore silence that person on the old slot.
So the reader half ships first and understands the new shape; the writer half
stays shut until no such reader is left.

```text
CHAT_CONVERSATION_NOTIFICATION_LEVELS_ENABLED=false   # committed default
```

### Why a ConfigMap edit is not enough

chat-service reads the key through `envFrom: configMapRef`, which Kubernetes
resolves **once, when a container starts**. Editing `nchat-config` changes what
the _next_ pod will read and nothing about the pods already serving. The
operation is therefore the whole sequence — patch, restart, wait, and prove what
the new pods actually loaded:

```bash
make prod-notification-levels ARGS="--status"
make prod-notification-levels ARGS="--set true"
make prod-notification-levels ARGS="--set false"
```

It validates the kube context and the namespace like every other production
mutation, refuses anything but `true`/`false`, patches `nchat-config`, reads the
value back, restarts `chat-service` in **both** slots, waits for each rollout,
and then execs into a Ready pod of each slot and reads
`CHAT_CONVERSATION_NOTIFICATION_LEVELS_ENABLED` out of its environment. Any step
failing stops it non-zero.

Both slots, because a cutover promotes whichever one is idle: restarting only
the active slot would leave the next cutover moving production back to the
previous behaviour with nothing reporting it. A slot scaled to zero has no pod
to verify and is reported as such — it reads the ConfigMap when it is scaled up.
A run that could verify no slot at all fails rather than claiming success.

Only chat-service is restarted. It is the only service that reads the key, and
the web app learns the capability from chat-service's own sidebar payload.

### Phase 1 — reader-first (this is the shipped state)

1. `make prod-blue-green-deploy-release RELEASE_CHECKOUT=<release>` (section 7)
   — applies migrations `000050`/`000051` as part of the release, then brings the candidate up with the committed
   `false`.
2. `make prod-notification-levels ARGS="--status"` — expect
   `nchat-config.CHAT_CONVERSATION_NOTIFICATION_LEVELS_ENABLED=false` and
   `false` on every slot that has pods.
3. `make prod-blue-green-smoke ARGS="--target <candidate>"`, the manual
   authenticated smoke, then `make prod-blue-green-cutover ARGS="--target
<candidate>"`.
4. Observation window (section 13).
5. `make prod-blue-green-drain-old ARGS="--target <old>"` — scales the old slot
   to zero, which is what closes its WebSockets through the application's own
   shutdown path (section 16).

Before considering Phase 2, confirm **no reader from before #136 is left**:

```bash
# 1. Every Ready pod of every slot is on the current release. `status` prints
#    CONSISTENT <sha>:<id> per slot and exits non-zero on a mixed one.
make prod-blue-green-status

# 2. The old slot has no pods at all — this is what proves its HTTP handlers and
#    its realtime hub are gone, not just idle.
kubectl get pods -n nchat-prod -l nchat.io/release-slot=<old> -o wide

# 3. notification-service is on the same release. It reads the preference
#    columns through the outbox projection, so an old worker is a reader too.
kubectl get pods -n nchat-prod \
  -l app.kubernetes.io/component=notification \
  -o 'custom-columns=POD:.metadata.name,SLOT:.metadata.labels.nchat\.io/release-slot,SHA:.metadata.annotations.nchat\.io/release-sha'
```

Step 2 is the one that covers live WebSocket connections: a realtime reader is a
process, so a slot with zero pods has none. `drain-old.sh` is what gets it
there, and it refuses while the active slot is not fully Ready.

### Phase 2 — enabling the writer

Precondition: the three checks above show only the current release.

```bash
make prod-notification-levels ARGS="--set true"
```

The command waits for both rollouts and prints the value each slot's pods
actually loaded. Then:

- smoke the granular write: as a normal user, set a channel to **Menções e
  respostas** in Perfil > Notificações and reload the page;
- a browser session that was already open keeps the capability it was served
  with, because the web app reads it from the sidebar payload it fetched. A
  reload — or any refetch of the sidebar — is what makes the select appear. The
  frontend is never the authority: with the gate shut the server refuses the
  granular mode with `503 notification_levels_unavailable` whatever the page
  offers.

### Rollback

The supported rollback of this feature is the **reader-compatible build with the
capability shut**:

```bash
make prod-notification-levels ARGS="--set false"
make prod-notification-levels ARGS="--status"   # expect false on every slot
```

The second command is the proof that no process is still running with `true`:
it reads the environment of a Ready pod of each slot, so a slot that was not
restarted shows its stale value and the command fails.

Rows already written as `mentions_replies` stay correct. Every reader in this
build understands them with the capability in either position — the gate stops
new granular writes, it never reinterprets an existing row — so unmuting such a
conversation still restores its level.

**Rolling back the release to a build from before #136 is not a supported
rollback of this feature.** Once Phase 2 has written `mentions_replies` rows,
such a build reads them as mutes and silences people who silenced nothing.
Recovering from that would need the data converting first — deleting the rows
whose `muted_at` is NULL, which is what migration `000050`'s down migration
does — and that is a data operation, not a slot switch. Roll back to the
reader-compatible build instead.

## 16c. Manual presence (issue #798)

Manual presence (Disponível, Ocupado, Não perturbe, Volto já, Ausente, Aparecer
offline) ships behind the same kind of **runtime capability, off in
production**, for the same reason as 16b: two slots share one database and one
Valkey, and a slot from before #798 does not know `chat.user_presence`'s manual
columns at all. It would show a person who chose **Aparecer offline** as online
and would not treat **Não perturbe** as a notification signal.

```text
CHAT_MANUAL_PRESENCE_ENABLED=false   # committed default
```

With the gate shut, `GET /api/chat/presence/me` answers with `"writable": false`
and the web app hides the state list; `PUT`/`DELETE` answer
`503 manual_presence_unavailable` before reaching the database. Readers do not
depend on the gate: every reader in this build honours a stored manual state
whichever way the gate stands.

```bash
make prod-manual-presence ARGS="--status"
make prod-manual-presence ARGS="--set true"
make prod-manual-presence ARGS="--set false"
```

The command is the same machinery as `prod-notification-levels` (both are thin
wrappers over `scripts/deploy/nchat-prod/chat-capability.sh`), on its own key:
it validates context and namespace, refuses anything but `true`/`false`, patches
`nchat-config`, restarts `chat-service` in **both** slots, waits for each
rollout and reads `CHAT_MANUAL_PRESENCE_ENABLED` out of a Ready pod of each slot.
It never touches the other gate's key, and an ordinary deploy or cutover never
touches this one.

### The capability the scripts check

`printenv` proves which value a pod loaded, not that its code understands it: a
build from before #798 started against the same ConfigMap loads `true` and
still ignores every manual state. So every release from #798 on stamps its
manual presence readers — `chat-service` and `notification-service` (the latter
reads Do Not Disturb through the outbox projection) — with a pod-template
annotation from its **own manifests**:

```text
nchat.io/capability-manual-presence: "v1"
```

Configuration cannot add it; an older release cannot carry it. The scripts read
it from the Deployments and from the pods themselves, and treat any read they
cannot complete as a refusal (fail closed).

### Phase 1 — reader-first (the shipped state)

1. `make prod-blue-green-deploy-release RELEASE_CHECKOUT=<release>` — applies
   migration `000065` (additive: one
   table, no change to existing ones) and brings the candidate up with `false`.
2. `make prod-manual-presence ARGS="--status"` — expect `false` on every slot
   with pods.
3. Smoke and cutover as usual, observation window (section 13), then
   `make prod-blue-green-drain-old ARGS="--target <old>"`.

**What the mixed window looks like.** While both slots serve WebSockets:

- nobody can hold a manual state (the gate is shut), so the old slot's ignorance
  of manual states shows nobody wrongly;
- the new slot keeps each person's reach under a per-user key
  (`nchat:chat:ws:presence-user:{ws}:{user}`) and **also** counts any assertion
  an old-slot replica wrote into a conversation roster, add-only. A person
  served by both slots is therefore not published `away`/`offline` by the new
  slot while the old one still serves an active session of theirs (limit: the
  new slot looks for old-slot assertions in one roster of the person, so an
  old-slot session that shares no conversation with it is not seen);
- the old slot publishes from its own per-conversation view, as it always did.
  Its events carry its own instant rather than the shared projection version,
  so an observer can see the two slots disagree for a person served by both.

The convergence bound of that disagreement is the drain, not a timer: scaling
the old slot to zero closes its sockets through the application's shutdown
path (which withdraws its assertions), the clients reconnect to the active slot
— the browser retries within its reconnect backoff — and each reconnection
starts from a `presence.snapshot` composed by the new code. Valkey keys written
by the new slot carry a 24 h TTL and need no cleanup if the release is abandoned.

### Phase 2 — opening the writer

```bash
make prod-manual-presence ARGS="--set true"
```

The command proves its precondition before it changes anything, in this order:

1. **Capability check, both slots.** For `chat-service` and
   `notification-service` in blue and green: every pod that can still serve —
   Ready or not, starting or draining; only `Succeeded`/`Failed` pods are
   ignored — must carry the annotation, and every Deployment that asks for
   replicas must carry it in its pod template. A slot drained to zero by
   `drain-old` passes on its pods (it has none); a slot still running the
   previous release, a reader without the annotation, or a rollout caught half
   way (old and new pods together) fails the command **before** the ConfigMap
   is touched, naming each workload or pod. A listing or a Deployment that
   cannot be read fails it too.
2. Confirmation.
3. **Activation record.** The first opening writes
   `nchat.io/manual-presence-activated=<UTC instant>` on `nchat-config`
   (an annotation, so no pod reads it). No script ever removes it. If it
   cannot be written, nothing else happens.
4. Patch, restart both slots, wait, verify the loaded value (as before), and
   run the capability check once more on the restarted pods.

The checks in 16b — current release everywhere, zero pods in the old slot — are
what the capability check now enforces; run `make prod-blue-green-status` for
the release identities as usual.

**From activation on, no incompatible release starts — in any slot.** An idle
slot is not inert: its `notification-service` claims rows from the outbox both
slots share (worker enabled by the shared ConfigMap, claims by lease, no slot
ownership), so a build that ignores Do Not Disturb would deliver to people who
asked for silence without ever being promoted. The check therefore runs before
a release's workloads exist, and it is not left to the release's own scripts —
a release from before #798 brings deploy scripts that never heard of it:

- `cd-prepare-production.yml` runs its YAML from the default branch, then checks
  that branch out a second time beside the release (`control-plane/`) and runs
  `control-plane/scripts/deploy/nchat-prod/require-release-capability.sh` on the
  release checkout **before** reserving the slot and before `deploy.sh`. It reads
  the activation record and renders the release's own production manifests
  (`kustomize build …/slots/blue`); once activated, a release whose
  `chat-service` or `notification-service` pod template lacks
  `nchat.io/capability-manual-presence: "v1"` — or whose manifests do not
  render, or name no such workload — stops the job. Nothing has been reserved,
  migrated, applied or scaled. The workflow contract
  (`scripts/ci/check_cd_workflows.py`) pins the two steps, their ref (the
  default branch, never the release) and their position.
- **By hand, the same split.** The supported manual deploy is
  `make prod-blue-green-deploy-release RELEASE_CHECKOUT=<checkout of the
release>`, typed in an up-to-date checkout of the default branch (the
  control plane). It runs that checkout's `require-release-capability.sh` on
  the release checkout and only then hands over to the **release's**
  `deploy.sh`, from the release checkout (section 7). The former
  `make prod-blue-green-deploy` — which ran the deploy script of whatever
  checkout it was typed in, so a release from before #798 deployed itself
  unchecked — is retired and refuses with a pointer to the new target. A
  checkout from before #798 mistaken for the control plane has no
  `prod-blue-green-deploy-release` target at all and fails before doing
  anything.
- `deploy.sh` (from this release on) repeats the rule on the exact candidate it
  rendered, before migrations and before `kubectl apply`.
- An unreadable activation record is a refusal (fail closed).

`make prod-blue-green-test` proves the manual path against the real tree of
the last commit before #798 (`b2ad1a6`, read from history — the release-safety
CI job checks out with `fetch-depth: 0` for it): after activation the
entrypoint refuses it with nothing migrated, applied, scaled, restarted or
moved, and before activation it hands the same tree to its own `deploy.sh`.

Before activation every release may be prepared (Phase 1), compatible or not.

**From activation on, cutover and rollback refuse an incompatible slot.**
`cutover.sh` and `rollback.sh` (both run from `main` by their workflows) read
the activation record; when it is present, the target slot's
`chat-service`/`notification-service` must carry the capability in their pod
templates — whatever their replica count — and in every pod. Otherwise the
command fails before any Service moves, explaining that manual presence was
enabled and the slot runs a build from before #798. If the record cannot be
read, the promotion is refused rather than guessed.
A browser that was already open learns `writable` from its next read of
`/api/chat/presence/me`: on reload, on reconnect of its WebSocket, or when the
menu is opened. Smoke: choose **Não perturbe · 1 hora**, confirm the dot in a
second browser, then **Redefinir status**.

Convergence of a write, nominal: the `PUT` publishes `presence.settings_changed`
on the bus before it answers, every replica serving the person refreshes them
and tells its rooms — sub-second. Expiry has no write: each replica's context
sweep (`presenceContextSweepInterval`, 30 s) notices it, so a manual state is
replaced by the automatic one at most ~30 s after `expires_at` (plus one sweep
per Valkey/database failure, which defers rather than guesses).

### Rollback

- **Closing the feature:** `make prod-manual-presence ARGS="--set false"`, then
  `--status` to prove no slot still runs with `true`. New writes stop; states
  already chosen remain in force until their `expires_at` (at most 31 days) —
  closing the writer never reinterprets a row, so nobody who chose to appear
  offline is suddenly shown.
- **Rolling back the release before Phase 2:** supported. The old build ignores
  the new table, the per-user Valkey keys expire on their own, and the migration
  is additive.
- **Rolling back the release after Phase 2 to a build from before #798 is
  refused by the scripts**, not only discouraged: such a build would show every
  person who chose **Aparecer offline** as online and ignore **Não perturbe**
  for notifications. Closing the gate does not lift the refusal — states
  already chosen stay stored until they expire. Roll back to (or forward to) a
  release from #798 on. If a pre-#798 build is truly unavoidable, it is a data
  decision taken outside these scripts: confirm no unexpired manual state is
  left (`SELECT count(*) FROM chat.user_presence WHERE manual_expires_at >
now()` returns 0) with the gate closed, then remove the activation annotation
  by hand (`kubectl annotate configmap nchat-config -n nchat-prod
nchat.io/manual-presence-activated-`) and record why in the release log.
- **Preparing a release is guarded too.** See "From activation on, no
  incompatible release starts" above: a release from before #798 is refused
  before its workloads exist, whichever slot it targets.

---

## 16d. Meeting realtime hints (issue #1056)

`meeting.updated` tells the subscribers of a meeting's conversation to re-read
it. Every chat-service from #1056 on accepts and fans the event out; the
**writer** is a runtime capability that is off in production:

```text
CHAT_MEETING_REALTIME_ENABLED=false   # committed default
```

A chat-service from before #1056 receives the event on the shared Valkey
channel, does not know its type and drops it as invalid (issue #948), logging
`ws: dropped invalid remote bus event`. Nothing breaks — clients of that slot
re-read meetings on reconnect and when the page becomes visible — but the
writer stays closed until no such slot is left:

```bash
make prod-blue-green-drain-old              # precondition: the old slot has no pods
make prod-meeting-realtime ARGS="--status"
make prod-meeting-realtime ARGS="--set true"
make prod-meeting-realtime ARGS="--set false"
```

The operation is the same as in section 16b — patch, restart `chat-service` in
both slots, wait, prove what each slot loaded — on its own key. Closing it again
stops new hints only; the convergence through reconnect, visibility and the
five-minute pass of the web client does not depend on it.

## 16e. Meeting cards in the timeline (issue #1057)

A meeting scheduled in a conversation is anchored there by a `meeting_scheduled`
system message, written in the transaction that creates the meeting; the card
the web renders reads the meeting itself. Every chat-service and web build from
#1057 on renders the anchor; the **writer** is a runtime capability that is off
in production:

```text
CHAT_MEETING_TIMELINE_CARDS_ENABLED=false   # committed default
```

The anchor lives in the shared database. A chat-service from before #1057 does
not know the event type: it does not fail, but it clears the type when it reads
the row, and its clients draw the generic "Evento da conversa" line instead of
the card (issue #948). So the writer opens only once no such slot is left:

```bash
make prod-blue-green-drain-old                # precondition: the old slot has no pods
make prod-meeting-timeline-cards ARGS="--status"
make prod-meeting-timeline-cards ARGS="--set true"
make prod-meeting-timeline-cards ARGS="--set false"
```

The operation is the same as in section 16b, on its own key. Closing it again
stops new anchors only; cards already written keep rendering, and a rollback to
a release from before #1057 shows them as the generic line. Meetings created
while the gate was closed have no card; there is no backfill.

## 16f. Meeting calls (issue #1060)

Entering a scheduled meeting's call — the first admission inside its join
window creates the call, the last participant leaving ends it — is a runtime
capability that is off in production:

```text
CHAT_MEETING_CALLS_ENABLED=false   # committed default
```

A meeting call is a `chat.calls` row with `target_type = 'meeting'`, shared by
every slot. A chat-service from before #1060 cannot authorize that call's lease
renewals, and a media-service from before it cannot issue its token, so a
participant whose connection lands on such a slot would drop (issue #948).
Migration `000075_meeting_calls` (the wider target check) ships with the
release and is harmless with the gate closed. Open it only once no chat-service
or media-service from before #1060 is left:

```bash
make prod-blue-green-drain-old         # precondition: the old slot has no pods
make prod-meeting-calls ARGS="--status"
make prod-meeting-calls ARGS="--set true"
make prod-meeting-calls ARGS="--set false"
```

The operation is the same as in section 16b, on its own key. Closed, the
meeting read stops telling readers their join window, so the web stops offering
Entrar, and new admissions are refused; calls in progress end as their
participants leave or their leases lapse. Rolling back to a release from before
#1060 requires the gate closed first and no active meeting call left.

## 16g. Read cursor request framing (issue #1218)

`POST /api/chat/{channels|dm}/{id}/read` takes an optional JSON body, and no body
means "mark the whole conversation read". A chat-service pod **before #1218**
reads that body only when `Content-Length` is positive. If the length is unknown
when the request reaches the pod — chunked HTTP/1.1, or HTTP/2 without
`content-length` — it ignores the body, can mark everything read, and answers
`200` (SEC-02). Pods from #1218 on read the body whatever its framing.

**This section is a mandatory gate before the rollout.** The local evidence below
does not replace the validation in `nchat-dev`.

What this means while the two kinds of pod coexist, and after a rollback:

- The `read_cursor` marker does not help: it is inside the ignored body. Neither
  does the `unread_epoch` guard of #1316, on a pod that has it but not #1218: the
  epoch is dropped with the body, so the mark-all is unguarded and can undo a
  manual "mark as unread". On a pod from #1217 on, `read_seq` advances too, for
  good.
- **A flat `400` rate is not evidence of safety.** The failure is a `200`, and
  neither the status nor the response tells it from an intended mark-all. `400`
  only reveals clients that send a shape #1218 refuses.
- A read never moves the read point back, so an unintended mark-all is not undone by
  rolling forward or by a retry.

**Before traffic can reach both kinds of pod:**

1. List the clients that send `last_read_message_id`. The web client in this
   repository sends a complete string, whose length the browser computes; page
   code cannot set `Content-Length` itself. Any other client must send a body of
   known size, not a stream.
2. Consider the whole path: ingress, any proxy or load balancer in front of it,
   and any service mesh. Each may change protocol or framing, so a length sent by
   the client is not proof of a length received by the pod.
3. Do not count on Traefik to protect an old pod. The Security Review of
   24/12/2026 tested v3.6.25 **locally**, over HTTP/1.1 and HTTP/2:

   | Request reaching Traefik | What the backend received                      |
   | ------------------------ | ---------------------------------------------- |
   | Known `Content-Length`   | The same length: an old pod reads the body     |
   | Body of unknown length   | `chunked`: an old pod ignores it and marks all |

   That is one version with a local configuration, not the real path. **Still to
   be validated in `nchat-dev`:** through the same ingress, with a test account,
   name an older message, with and without a known length, over each protocol the
   edge accepts, against a pod before #1218. With a known length, newer messages
   must still be unread. Record the version, the protocols and the result.

4. If a known length is not preserved, or if any client in step 1 sends a body of
   unknown length, stop. Refusing or buffering unknown-length
   bodies at the edge for this route is a possible mitigation, but it is an
   infrastructure change with its own test, review and approval. #1218 changes no
   production infrastructure.

**Capabilities.** Keep every capability for individual exposure off while any slot
that can receive traffic runs a release before #1218, the retained rollback target
included. #1218 ships none.

**Rollback floor: #1218.** A target before it reintroduces SEC-02, and with it
the loss of the `unread_epoch` guard. The schema gate does not report this,
because the schema is compatible, so the operator has to check it. Any exception
needs, before traffic moves:

- the explicit approval of a named person;
- a risk assessment: which clients send a body of unknown length, for how long the
  old pod will serve, and why no target from #1218 on is usable;
- both recorded in the rollback reason, and the steps above applied again.

On the first rollout of #1218 the retained slot is by definition below the floor.
Settle before the cutover whether that exception is approved. If an exposure
capability was ever on, turning it off does not reach tabs that already loaded it,
which is one more reason not to go below the floor.

**Open tabs after a rollback.** If the target does not know `unread_epoch` (before
#1316, so already below the floor), every open tab of a reader who has marked a
conversation as unread keeps the higher epoch, discards the answers of the old pod
as stale, and its counter for that conversation freezes. The database is not
affected. As a temporary mitigation, ask people to **reload the open tabs** after
the traffic moves. The fix belongs in the web client and is not part of #1218
(DR-I-006).

**Production blockers inherited from #1316.** These do not block the merge of
#1218. They block promotion to production until they are resolved, which for
DR-I-001 starts with a Product decision (ADR-0006 §14.4):

- **DR-I-001:** `POST …/unread` can move the cursor forward and hide messages that
  were never read.
- **DR-I-002:** with more than 100 unread messages, the "Novas mensagens" boundary
  lands too late and older unread messages stay above it.

## 16h. Unread by message_seq (issue #1221)

`CHAT_MESSAGE_SEQ_UNREAD_ENABLED` makes the sidebar badge, the first unread
message, "Novas mensagens" and the order of the timeline follow `message_seq`
instead of `(created_at, id)`. It ships **off**, and a deploy never opens it.

**Opening it is not approved.** The order (D-3), the unread model (D-8) and the
pagination policy (D-9) are proposals (ADR-0006 §14.3.4). The steps below are for
after that approval, and the first run belongs in a rehearsal environment.

### Before opening

1. **Sequencing is active and the history is numbered**: the message sequence
   section above, `backfill-message-seq.sh all` included.
2. **No chat-service from before #1221 is left, in either slot**
   (`make prod-blue-green-drain-old`). Such a pod marks conversations unread
   without lowering the frontier, which would hide those messages.
3. **Seed the frontier**, as the migration owner, with the password in
   `PGPASSFILE`:

   ```bash
   bash scripts/db/seed-unread-seq.sh   # rows per transaction: 500
   ```

   It prints counts only and exits non-zero while any row is blocked by an
   unnumbered message. It only establishes or lowers a frontier, so run it again
   after an interruption, or after an older release served traffic. **It refuses
   to run while the capability is open**, because it would lower frontiers by
   claims that do not decide unread then. Every batch checks two things on the
   database it writes to: the recorded opening, and whether a chat-service that
   loaded the capability is still connected, as during a rollout or after a manual
   change of the key. Run it off-peak and watch the first batches: each locks its
   rows, and waits at most 2 s for a lock.

4. **Measure**, read-only:

   ```bash
   psql "$MIGRATIONS_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/db/verify-unread-seq.sql
   ```

   | Measure                            | Before opening                                                                   |
   | ---------------------------------- | -------------------------------------------------------------------------------- |
   | `unsequenced messages`             | Must be 0                                                                        |
   | `unseeded`                         | Must be 0                                                                        |
   | `legacy-unread under the frontier` | Must be 0: opening would hide them                                               |
   | `legacy-read above the frontier`   | Messages already read that will count again. Safe, but visible: part of approval |

5. **Settle what the approval has to accept:** the count above, the rollback floor
   below, and the open items of ADR-0006 §14.3.4, `notification-service` among
   them.

### Open, check and close

```bash
make prod-message-seq-unread ARGS="--status"
NCHAT_PROD_MESSAGE_SEQ_UNREAD_APPROVAL='#<issue>' make prod-message-seq-unread ARGS="--set true"
NCHAT_PROD_MESSAGE_SEQ_UNREAD_CLOSE_APPROVAL='#<issue>' make prod-message-seq-unread ARGS="--set false"
```

The operation is the one of section 16b on its own key. Opening also requires the
approval reference, refuses while a slot has a pod from before #1221, and runs the
measure of step 4 first. It records the approval and the instant on the database
(`scripts/db/mark-unread-seq.sql`), which waits for a running seeding batch, and
on `nchat-config`, both before the key changes. Change the key only with this
command: re-applying the shared overlay sets it back to `"false"` without a
measure, so do not do that while it is open. Where the command does not run
(`nchat-dev`), run `mark-unread-seq.sql` by hand around the change. Open tabs keep their loaded window until they reconnect.

**Rollback floor.** Until the first opening it is #1218 (section 16g); a rollback
below #1221 means seeding again. From the first opening on it is **#1221**, also
after closing: `cutover.sh` and `rollback.sh` refuse a target from before it.

**Closing is not a way back to how things were.** The previous predicate goes by
date, so what was published out of order and is still unread can leave the count.
So the command needs an approval of its own, not the one that opened it, and a
completed measure (`legacy-read above the frontier`):

- **A divergence is an answer.** It is printed, and the confirmation follows.
  Record the number with the approval.
- **A measure that failed is not.** Without a connection, credentials or active
  sequencing the command stops and changes nothing. Fix the cause and run it
  again.

No emergency exception to this is approved: closing without a measure needs a
decision under D-8 first. An application rollback (`rollback.sh`) does not depend
on the measure, and does not close the capability either.

If the command stops after the key changed, run it again: until it ends, the
database still records the capability as open and the seeding stays refused.
Opening again needs a new approval, the seeding of
step 3 once more and the same gate. Messages read while it was open may then count
as unread again.

## 16i. Read exposure collection (issue #1364, E7)

`CHAT_MESSAGE_EXPOSURE_ENABLED` lets chat-service collect which messages each person
was shown. It ships **off**, a deploy never opens it, and alone it collects nothing:
the database has a gate of its own (`chat/000089`), and a reader who was not given
notice is never collected from.

**Opening it in production is not approved.** What has to be true, and who has to
approve it, is in [`read-exposure-rollout-1364.md`](read-exposure-rollout-1364.md).

```bash
make prod-message-exposure ARGS="--status"
NCHAT_PROD_MESSAGE_EXPOSURE_APPROVAL='#<issue>' make prod-message-exposure ARGS="--set true"
make prod-message-exposure ARGS="--set false"
```

The operation is the one of section 16b on its own key, with `MIGRATIONS_DATABASE_URL`
as in section 16h.

- **Opening** needs the approval and one settled release in every slot that has pods,
  the rollback target included, whose chat-service carries
  `nchat.io/capability-read-exposure-gate: v1`. A slot that cannot be read stops it. A
  slot drained to zero is not a rollback target and is left out. Then the database
  opens its gate, or refuses with every reason, and only then the key changes. After a
  restore, also set `NCHAT_PROD_MESSAGE_EXPOSURE_RESTORE_REF`.
- **Closing** needs no approval. The database goes first, which stops both slots at
  once, and the key follows even when the database cannot be reached. If the command
  says that the database is still open, run it again.
- **While it is open**, `cutover.sh` and `rollback.sh` refuse a slot from before the
  gate. Close the collection, which erases nothing, and run them again.
- **If opening stops after the database opened**, nothing is collected while the key
  is `false`. Run it again, or close it.

Change the key only with this command: re-applying the shared overlay sets it back to
`"false"` and leaves the gate open.

## 17. Troubleshooting

| Symptom                                | What it means                                                              | Action                                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `missing Secret: <name>`               | a prerequisite is absent; nothing was applied                              | provision it, re-run                                                                                                          |
| migration Job fails                    | schema not advanced; release blocked                                       | find the Job by label and read its logs (below); fix forward, do not cut over                                                 |
| `slot X is MIXED`                      | a deploy reached only some workloads                                       | re-run deploy for that slot; do not promote                                                                                   |
| `slot X is not deployed`               | no workloads exist                                                         | deploy the candidate first                                                                                                    |
| candidate Ready but cutover blocked    | release inconsistent, or evidence stale                                    | `status`, then re-smoke                                                                                                       |
| smoke evidence rejected                | candidate changed after smoke, or was rebuilt from the same commit         | re-run smoke, use the new `slot:sha:release-id`                                                                               |
| `-> MISSING` in status                 | a stable Service was deleted                                               | re-apply the shared half                                                                                                      |
| `-> UNSET` in status                   | a Service never got its slot selector                                      | re-apply shared, or converge with cutover                                                                                     |
| `preflight capacity inconclusive`      | cluster did not report a dimension                                         | check by hand, then `NCHAT_PROD_ALLOW_INCONCLUSIVE_CAPACITY=1`                                                                |
| `capacity evidence ... is unusable`    | snapshot absent, stale, incomplete or altered                              | collect it again with `make prod-capacity-evidence`; never point the deploy at a directory you did not produce or receive     |
| `capacity preflight refused its input` | a candidate manifest or evidence file that does not parse                  | read the `[ERROR] invalid ... input: line N` above it; collect the evidence again — the override does not apply to this case  |
| `cannot hold a second slot`            | quota or nodes genuinely too small                                         | raise quota or free capacity; do not force                                                                                    |
| `the shared stateful layer must exist` | `stateful.sh` was never run                                                | run `make prod-stateful-apply`, then bootstrap again                                                                          |
| PVC stuck `Pending`                    | host directory missing or wrongly owned                                    | create it as in 3b.2; do **not** delete the PV                                                                                |
| media-service never Ready              | the AWS LiveKit is unreachable from the pod, or `LIVEKIT_API_URL` is wrong | the `livekit-api` probe is failing; check 3b.3.3 and the egress policy `nchat-allow-livekit-api-egress`                       |
| `pv/X points at '...'`                 | an existing volume drifted from this overlay                               | reconcile by hand; the script will not delete a volume                                                                        |
| calls connect then drop                | no relay available for that client                                         | see 3b.3.4 — TURN strategy is an open item; check the AWS security group first. Nothing is forwarded on srv-apps-01 for media |
| token issued, browser never connects   | the CSP blocks the host, or the URL is not the AWS one                     | reconcile `NCHAT_WEB_LIVEKIT_CONNECT_SRC` with `LIVEKIT_API_URL`; `prod-blue-green-check` asserts they name one host          |
| cutover stopped part-way               | mixed state                                                                | re-run with the **same** `--target`                                                                                           |

### Finding the migration Job

Jobs are named per release, so there is no fixed `nchat-migrations` to address.
Find them by label:

```bash
kubectl -n nchat-prod get jobs \
  -l app.kubernetes.io/component=migrations \
  -o custom-columns=\
NAME:.metadata.name,\
RELEASE:.metadata.annotations.nchat\\.io/release-sha,\
SUCCEEDED:.status.succeeded,\
FAILED:.status.failed
```

Then read the one you want:

```bash
JOB=nchat-migrations-<first 12 characters of the release SHA>
kubectl -n nchat-prod logs "job/$JOB" --all-containers --tail=200
kubectl -n nchat-prod describe "job/$JOB"
```

A failed Job is deliberately left in place: it is the evidence, and the deploy
refuses to run again for that release until someone has looked at it. A Job that
completed is reused rather than re-run, which is what makes "once per release"
true.

### A migration that has to be undone

Application rollback is a selector change and does **not** touch the schema.
It does not touch storage either: **no rollback, drain or cutover deletes a
PersistentVolume, a claim or a StatefulSet**, and none of the release scripts is
capable of it. If a rollback ever seems to call for removing a volume, it does
not — that is a data operation with its own review, taken from the backup in
3b.7.
Reverting a migration is a separate, deliberate procedure with its own review
and its own backup restore point; never trigger it implicitly by swapping slots.
The reason the expand/contract rule is enforced is precisely so this is almost
never needed.

---

## 18. First production checklist

```text
[ ] release commit SHA frozen
[ ] CI green on that SHA
[ ] security and quality gates green
[ ] migrations reviewed for Blue/Green compatibility
[ ] PostgreSQL backup taken
[ ] restore rehearsed from that backup
[ ] namespace nchat-prod exists
[ ] Secrets provisioned: nchat-secrets, nchat-postgres-admin,
    nchat-postgres-runtime, nchat-postgres-migrator, nchat-file-encryption,
    ghcr-pull
[ ] LIVEKIT_API_KEY and LIVEKIT_API_SECRET sealed into nchat-prod/nchat-secrets
    (first release: dev's values, production's own Secret — see 3b.4.1)
[ ] no other Secret value copied from nchat-dev
[ ] host directories created and owned as in 3b.2
[ ] topology.env carries the confirmed LiveKit URL and CSP (3b.3)
[ ] AWS LiveKit reachable from both slots (3b.3.3)
[ ] dedicated production LiveKit key scheduled for a post-release window (3b.4.2)
[ ] make prod-stateful-apply run; postgres, valkey and seaweedfs Ready
[ ] four PVs Bound with reclaim policy Retain
[ ] stateful layer running: postgres, valkey, seaweedfs-filer
[ ] topology.env prepared with real hosts and preview allowlist
[ ] DNS resolves for the stable, admin and preview hosts
[ ] TLS certificate issued and chain valid
[ ] Keycloak production client configured, preview callbacks registered
[ ] cluster capacity sufficient for two slots
[ ] bootstrap run; Blue Ready
[ ] automated smoke passed on Blue
[ ] authenticated smoke completed with two accounts in two browsers
[ ] WebSocket delivery verified in both directions
[ ] upload, download, preview and ClamAV rejection verified
[ ] audio call, video call, screen share and reconnect verified (3b.3.3)
[ ] TURN strategy determined and a relay-forced call tested (3b.3.4)
[ ] monitoring dashboards reachable and showing both slots
[ ] this runbook accessible to whoever is on call
[ ] named owner for the rollback decision
```

Nothing above is pre-ticked: each depends on an operation that has not happened.

---

## 19. Known limitation — auth-service

`auth-service` runs **one** replica per slot. Its avatar volume is
ReadWriteOnce and a single replica owns writes
(`infra/k8s/base/services/auth-service/avatar-pvc.yaml`). Consequences:

- it has **no** PodDisruptionBudget. Over one replica, `minAvailable: 1` would
  block every voluntary eviction and make node drains impossible, while
  `maxUnavailable: 1` would permit exactly the eviction it appears to guard.
  Neither is a guarantee, so none is claimed.
- during a release both slots' auth-service pods mount the same claim. The
  volume's node affinity co-locates them and they only create distinct files, so
  it is safe but not scalable.
- a node drain will briefly interrupt authentication.

The fix is RWX or avatars in object storage — a data-model change, not part of
issue #626.

---

## 20. Rehearsal — the two directions of Blue/Green

Issue #933 requires the full lifecycle to be exercised before it is trusted.
Two scenarios cover it. **Neither has been executed against a real cluster
yet**, and nothing here may be ticked from reading it: an unexecuted rehearsal
is a pending operational task, not a passed one.

What _has_ been executed is the simulated half, against a fake kubectl with no
cluster and no network:

```bash
make cd-workflows-check             # the six workflow contracts
make cd-workflows-test              # and the mutations they must refuse
make prod-lifecycle-test            # reservation, retention, drain, preflights
make prod-rollback-schema-test      # the schema gate, both directions
make prod-blue-green-test           # the canonical scripts
make prod-capacity-test             # the capacity gate and its evidence
make dev-smoke-test                 # the nchat-dev smoke
```

### Scenario A — cutover, then rollback

Starting state: blue active, green idle and not reserved.

| #   | Action                                                           | Expected                                                               |
| --- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | merge to `main`; watch `CI`                                      | `CI / Required` green                                                  |
| 2   | `CD / Prepare Production` starts on its own                      | no SHA typed anywhere                                                  |
| 3   | the `capacity` job                                               | evidence uploaded, deployer reads no Node                              |
| 4   | the `candidate` job                                              | candidate = green; summary says traffic remains on blue                |
| 5   | `kubectl get cm nchat-release-state -n nchat-prod -o yaml`       | `candidate_slot: green`, `candidate_release`, `prepare_run_id`         |
| 6   | `make prod-blue-green-status`                                    | blue ACTIVE, green CANDIDATE, both CONSISTENT                          |
| 7   | Actions → **Production / Cutover** → Run workflow                | converges on green; post-cutover smoke PASS                            |
| 8   | the record again                                                 | `active_slot: green`, `rollback_reserved_slot: blue`, `cutover_at` set |
| 9   | `kubectl get deploy -n nchat-prod -l nchat.io/release-slot=blue` | blue still running, replicas unchanged                                 |
| 10  | Actions → **Production / Rollback**, target `blue`, a reason     | schema gate PASS; converges on blue; post-rollback smoke PASS          |
| 11  | the record again                                                 | `active_slot: blue`, `rollback_reserved_slot` **empty**                |
| 12  | the rollback summary                                             | from, to, reason, release, schema, selectors, smoke                    |

Also prove, in the same scenario:

- **retry converges.** Before step 7, patch two stable Services to green by
  hand to simulate a half-finished cutover, then run the cutover. It must
  converge every Service on green and never invert to blue.
- **stale candidate blocks.** Redeploy the candidate slot by hand between
  preparation and cutover. The cutover must refuse at the identity check, with
  production untouched.

### Scenario B — cutover, retention, retirement, reuse

Starting state: green active, blue reserved (the end of scenario A, step 8).

| #   | Action                                                           | Expected                                                      |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | merge to `main` **within** the retention window                  | `CD / Prepare Production` FAILS, naming the seconds remaining |
| 2   | wait out `NCHAT_PROD_ROLLBACK_RETENTION_SECONDS`                 | —                                                             |
| 3   | re-run the failed preparation                                    | retires blue: `drain-old.sh`, then `replicas=0` proved        |
| 4   | `kubectl get deploy -n nchat-prod -l nchat.io/release-slot=blue` | Deployments present, `replicas: 0`                            |
| 5   | the same run continues                                           | candidate = blue, deployed, smoked                            |
| 6   | the record                                                       | `rollback_reserved_slot` empty, `candidate_slot: blue`        |
| 7   | **Production / Cutover**                                         | converges on blue; green becomes the reservation              |
| 8   | no rollback this time; observe                                   | green stays running for the whole window                      |

Also prove, in the same scenario:

- **an unhealthy active slot blocks the retirement.** Scale one workload of the
  active slot to zero before step 3. Preparation must refuse, and blue must
  still be running afterwards.
- **a failed post-cutover smoke blocks the retirement.** Break the release so
  the post-cutover smoke fails, wait out the retention window, then prepare the
  next release. It must refuse with "no post-traffic smoke is recorded", the
  rollback slot must still be running, and
  `make prod-blue-green-record-traffic-smoke` must unblock it only once the
  smoke genuinely passes.
- **a schema-incompatible rollback blocks.** Ship a migration carrying
  `-- nchat:blue-green contract-phase`, cut over, then attempt a rollback. It
  must refuse before touching a selector and name the incident procedure.

### Recording the result

Record, per scenario and per row: the run URL, the release identity, the
selectors before and after, and the contents of `nchat-release-state`. A row
with no evidence counts as not executed.
