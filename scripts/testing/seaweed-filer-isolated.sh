#!/usr/bin/env bash
# Real SeaweedFS Filer on container loopback only. The keys are discarded.
#
# Modes:
#   (none) | --https | --legacy-fixture  authorization check on 4.29 (CI)
#   --upgrade   authorization on 4.29 and 4.55, then the persistent lifecycle:
#               install and restart (4.29), cold backup, upgrade and restart
#               (4.55), restore into a new volume, restart, upgrade, cleanup
#   --control   the same lifecycle without changing the image (4.29 only)
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
fixture="$(mktemp -d /tmp/nchat-filer-auth.XXXXXXXX)"
image='chrislusf/seaweedfs@sha256:d47c7ee99fcb951351d7194915f4e3a5ea604a8e8871183d713907dec4fb9bf5'
name="nchat-filer-auth-${fixture##*.}"
upgrade_image='chrislusf/seaweedfs@sha256:7ca46aeae2f223b37e5d91593c17ab37738eec6df6ab69b48a0487f7643342b9'
# Fixture identity: dialled as 127.0.0.1, verified by DNS SAN like the
# deployed client (SEAWEEDFS_FILER_TLS_SERVER_NAME).
server_name='seaweedfs.nchat-fixture.k3s.nic-labs.com'
mode="${1:-}"
persistent=0
[[ "$mode" != "--upgrade" && "$mode" != "--control" ]] || persistent=1
volumes=()
cleanup() {
 if [[ "$persistent" == 1 ]]; then docker logs "$name" >&2 || true; fi
 docker rm -f -v "$name" >/dev/null 2>&1 || true
 for volume in "${volumes[@]}"; do docker volume rm "$volume" >/dev/null 2>&1 || true; done
 rm -rf -- "$fixture"
}
trap cleanup EXIT
docker image inspect "$image" >/dev/null
[[ "$mode" != "--upgrade" ]] || docker image inspect "$upgrade_image" >/dev/null
https=0
if [[ "$mode" == "--https" || "$persistent" == 1 ]]; then
 https=1
 openssl req -new -x509 -nodes -days 1 -newkey ed25519 -subj /CN=nchat-filer-fixture \
  -addext "subjectAltName=DNS:$server_name,IP:127.0.0.1" -keyout "$fixture/tls.key" -out "$fixture/tls.crt" 2>/dev/null
fi
python3 - "$fixture" "$mode" <<'PY'
from pathlib import Path
import secrets
import sys
root = Path(sys.argv[1])
read = secrets.token_hex(32)
write = secrets.token_hex(32)
(root / "read.key").write_text(read)
(root / "write.key").write_text(write)
config = "" if sys.argv[2] == "--legacy-fixture" else (
    f'[jwt.filer_signing]\nkey = "{write}"\n[jwt.filer_signing.read]\nkey = "{read}"\n')
if sys.argv[2] in {"--https", "--upgrade", "--control"}:
    config += ('[https.filer]\ncert = "/test/tls.crt"\nkey = "/test/tls.key"\n'
               'disable_tls_verify_client_cert = true\n')
(root / "security.toml").write_text(config)
PY
(cd "$root" && CGO_ENABLED=0 go test -c ./services/file-service/internal/storage -o "$fixture/storage.test")
# -master.peers=none makes the single master resume raft at once (fastResume);
# without it every restart waits a random 10-20 s election.
start_filer() {
 local target="$1"
 shift
 docker run -d --pull=never --network none --name "$name" "$@" \
  --mount "type=bind,source=$fixture,target=/test,readonly" \
  --mount "type=bind,source=$fixture/security.toml,target=/etc/seaweedfs/security.toml,readonly" \
  "$target" server -master.peers=none -ip=127.0.0.1 -ip.bind=127.0.0.1 -filer -dir=/data -volume.max=4 -master.volumeSizeLimitMB=8 >/dev/null
}
# 4.55 has master /readyz (4.29 answers 404); the test records it, but the
# readiness gate on both versions is Filer /healthz.
has_master_readyz() {
 if [[ "$1" == "$upgrade_image" ]]; then echo 1; else echo 0; fi
}
run_filer_test() {
 local started
 started="$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$name")" +%s%3N)"
 docker exec -e NCHAT_FILER_TEST=owned-network-none -e NCHAT_FILER_HTTPS="$https" \
  -e SSL_CERT_FILE=/test/tls.crt -e "NCHAT_FILER_UPGRADE_PHASE=${2:-}" \
  -e "NCHAT_FILER_TLS_SERVER_NAME=$server_name" -e "NCHAT_FILER_STARTED_AT_MS=$started" \
  -e "NCHAT_FILER_MASTER_READYZ=${3:-0}" "$name" /test/storage.test \
  -test.v -test.run "^$1$" -test.timeout 40s
}
# Graceful stop within the pod's grace period; a SIGKILL (137) fails the run.
stop_filer() {
 local begin code
 begin="$(date +%s%3N)"
 docker stop -t 60 "$name" >/dev/null
 code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
 printf 'stop: %s ms, exit code %s\n' "$(($(date +%s%3N) - begin))" "$code"
 docker logs "$name" >&2
 docker rm "$name" >/dev/null
 [[ "$code" != 137 ]]
}
check_authorization() {
 start_filer "$1" --tmpfs /data:rw,nosuid,size=256m
 run_filer_test TestOwnedFilerReadIdentityCannotModifyOriginal
 docker rm -f -v "$name" >/dev/null
}
if [[ "$persistent" == 0 ]]; then
 check_authorization "$image"
 exit
fi

next_image="$image"
if [[ "$mode" == "--upgrade" ]]; then
 next_image="$upgrade_image"
 for target in "$image" "$upgrade_image"; do
  printf 'Filer authorization on %s\n' "$target"
  check_authorization "$target"
 done
fi
data="$name-data"
backup="$name-backup"
restored="$name-restored"
volumes=("$data" "$backup" "$restored")
for volume in "${volumes[@]}"; do docker volume create "$volume" >/dev/null; done
helper() {
 docker run --rm --pull=never --network none "$@"
}
listing() {
 helper --mount "type=volume,source=$1,target=/data,readonly" --entrypoint sh "$image" \
  -c 'cd /data && { find . -type f -exec stat -c "%u:%g %a %s %Y %n" {} +; find . ! -type f -exec stat -c "%u:%g %a %F %n" {} +; } | sort'
}
phase() {
 local step="$1" target="$2" volume="$3"
 printf 'Filer persistent phase %s (%s, volume %s)\n' "$step" "$target" "$volume"
 start_filer "$target" --mount "type=volume,source=$volume,target=/data"
 run_filer_test TestOwnedFilerPersistentUpgrade "$step" "$(has_master_readyz "$target")"
 stop_filer
}
phase install "$image" "$data"
phase restart "$image" "$data"
# Cold backup of the whole /data, owners and modes kept, from a stopped server.
listing "$data" >"$fixture/backup.listing"
helper --mount "type=volume,source=$data,target=/data,readonly" \
 --mount "type=volume,source=$backup,target=/backup" --entrypoint tar "$image" -cpf /backup/data.tar -C /data .
helper --mount "type=volume,source=$backup,target=/backup,readonly" --entrypoint sha256sum "$image" /backup/data.tar
printf 'backup: %s entries\n' "$(wc -l <"$fixture/backup.listing")"
phase upgrade "$next_image" "$data"
phase restart-upgraded "$next_image" "$data"
# Restore into a new, empty volume (the image's /data is not copied in).
helper --mount "type=volume,source=$restored,target=/data,volume-nocopy=true" \
 --mount "type=volume,source=$backup,target=/backup,readonly" --entrypoint tar "$image" -xpf /backup/data.tar -C /data
listing "$restored" >"$fixture/restored.listing"
diff "$fixture/backup.listing" "$fixture/restored.listing"
# BusyBox tar does not restore directory mtimes, so directories compare
# without them.
printf 'restore: owners and modes match the backup, and so do file sizes and mtimes\n'
phase restore "$image" "$restored"
phase restart-restored "$image" "$restored"
phase upgrade-restored "$next_image" "$restored"
printf 'Filer persistent lifecycle passed (%s)\n' "$mode"
