#!/usr/bin/env bash
# Dedicated PostgreSQL matrix (16.10, 17, 18.6; NCHAT_PG_VERSIONS selects) and ClamAV in a
# network-none fixture. Receipts use real SeaweedFS HTTPS (CLAMAV_EFFICACY_FILER_IMAGE overrides 4.29).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=scripts/testing/postgres-images.sh
source "$ROOT/scripts/testing/postgres-images.sh"
postgres_versions_valid
TEST='^TestIsolatedMalwareEfficacyHTTP$'
coverage_build=()
coverage_docker=()
verifier_coverage=()
coverage_test=()
test_network=(--network none)
filer_mounts=()
if [[ "${1:-}" == --receipts ]]; then
 TEST='^TestIsolatedReceiptEfficacy$'
fi
TASK_DIR="$(mktemp -d /tmp/nchat-efficacy.XXXXXXXX)"
PG_NAME=""; SOCKET_VOLUME=""; FILER_NAME=""
cleanup() {
 if [[ -n "$FILER_NAME" ]]; then docker rm -f -v "$FILER_NAME" >/dev/null 2>&1 || true; fi
 if [[ -n "$PG_NAME" ]]; then docker rm -f -v "$PG_NAME" >/dev/null; fi
 if [[ -n "$SOCKET_VOLUME" ]]; then docker volume rm "$SOCKET_VOLUME" >/dev/null; fi
 rm -rf -- "$TASK_DIR"
}
trap cleanup EXIT
mkdir -m 0755 "$TASK_DIR/runner"
IMAGE='clamav/clamav:1.4.7@sha256:ac15046e610610347c459afabea6683a52cd041c7a10adf5f050ebb05525d62d'
docker image inspect "$IMAGE" >/dev/null
if [[ -n "${CLAMAV_EFFICACY_COVERAGE_PROFILE:-}" ]]; then
 mkdir "$TASK_DIR/coverage"
 chmod 0777 "$TASK_DIR/coverage"
 coverage_build=(-covermode=atomic -coverpkg=./services/file-service/...)
 coverage_docker=(--mount "type=bind,source=$TASK_DIR/coverage,target=/coverage")
 if [[ "${1:-}" == --receipts ]]; then
  mkdir -m 0777 "$TASK_DIR/coverage/verifier"
  verifier_coverage=(-cover "${coverage_build[@]}")
  coverage_docker+=(-e GOCOVERDIR=/coverage/verifier)
 fi
fi
cp "$ROOT/infra/k8s/base/services/clamav/clamd.conf" "$TASK_DIR/runner/clamd.conf"
(cd "$ROOT" && CGO_ENABLED=0 go test -c "${coverage_build[@]}" ./services/file-service/internal/http -o "$TASK_DIR/runner/http.test")
if [[ "${1:-}" == --receipts ]]; then
 FILER_IMAGE="${CLAMAV_EFFICACY_FILER_IMAGE:-chrislusf/seaweedfs@sha256:d47c7ee99fcb951351d7194915f4e3a5ea604a8e8871183d713907dec4fb9bf5}"
 docker image inspect "$FILER_IMAGE" >/dev/null
 (cd "$ROOT" && CGO_ENABLED=0 go build "${verifier_coverage[@]}" -o "$TASK_DIR/runner/file-service" ./services/file-service/cmd/file-service)
 mkdir -m 0700 "$TASK_DIR/filer"
 mkdir -m 0755 "$TASK_DIR/filer-reader" "$TASK_DIR/filer-writer"
 openssl req -new -x509 -nodes -days 1 -newkey ed25519 -subj /CN=nchat-filer-efficacy \
  -addext subjectAltName=DNS:seaweedfs.nchat-fixture.k3s.nic-labs.com,IP:127.0.0.1 -keyout "$TASK_DIR/filer/tls.key" -out "$TASK_DIR/runner/filer.crt" 2>/dev/null
 cp "$TASK_DIR/runner/filer.crt" "$TASK_DIR/filer/tls.crt"
 python3 - "$TASK_DIR" <<'PYFIXTURE'
from pathlib import Path
import secrets
import sys

root = Path(sys.argv[1])
read, write = secrets.token_hex(32), secrets.token_hex(32)
(root / "filer-reader/read.key").write_text(read)
(root / "filer-writer/read.key").write_text(read)
(root / "filer-writer/write.key").write_text(write)
(root / "filer/security.toml").write_text(
    f'[jwt.filer_signing]\nkey = "{write}"\n[jwt.filer_signing.read]\nkey = "{read}"\n'
    '[https.filer]\ncert = "/fixture/tls.crt"\nkey = "/fixture/tls.key"\n'
    'disable_tls_verify_client_cert = true\n'
)
PYFIXTURE
 chmod 0644 "$TASK_DIR/runner/filer.crt" "$TASK_DIR/"filer-{reader,writer}/*.key
 FILER_NAME="nchat-d-filer-${TASK_DIR##*.}"
 docker run -d --pull=never --network none --name "$FILER_NAME" --memory 512m --cpus 1 \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs "/data:rw,nosuid,size=256m,uid=$(id -u),gid=$(id -g),mode=700" \
  --mount "type=bind,source=$TASK_DIR/filer,target=/fixture,readonly" \
  --mount "type=bind,source=$TASK_DIR/filer/security.toml,target=/etc/seaweedfs/security.toml,readonly" \
  "$FILER_IMAGE" server -ip=127.0.0.1 -ip.bind=127.0.0.1 -master.peers=none -filer -dir=/data -volume.max=4 -master.volumeSizeLimitMB=8 >/dev/null
 test_network=(--network "container:$FILER_NAME")
 filer_mounts=(--mount "type=bind,source=$TASK_DIR/filer-reader,target=/filer-reader,readonly"
  --mount "type=bind,source=$TASK_DIR/filer-writer,target=/filer-writer,readonly" -e SSL_CERT_FILE=/test/filer.crt)
fi
for version in $NCHAT_PG_VERSIONS; do
 PG_IMAGE="$(postgres_image "$version")"
 PG_NAME="nchat-d-efficacy-$version-${TASK_DIR##*.}"
 SOCKET_VOLUME="$PG_NAME-socket"
 docker volume create "$SOCKET_VOLUME" >/dev/null
 docker run -d --pull=never --name "$PG_NAME" --network none --memory 512m --cpus 1 --pids-limit 128 \
  --mount "type=volume,source=$SOCKET_VOLUME,target=/var/run/postgresql" \
  --mount "type=bind,source=$ROOT/migrations,target=/repo/migrations,readonly" \
  --mount "type=bind,source=$ROOT/scripts/db/grant-runtime.sql,target=/repo/grant-runtime.sql,readonly" \
  --tmpfs /var/lib/postgresql:rw,nosuid,size=256m \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=nchat_scan_test "$PG_IMAGE" >/dev/null
 for _ in {1..100}; do
  if docker exec "$PG_NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.1
 done
 docker exec "$PG_NAME" psql -q -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
  'CREATE ROLE nchat_migrator LOGIN; CREATE ROLE nchat_app LOGIN; ALTER DATABASE nchat_scan_test OWNER TO nchat_migrator;'
 if [[ "${1:-}" == --receipts ]]; then
  docker exec "$PG_NAME" psql -q -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
   'CREATE ROLE nchat_file_ingest IN ROLE nchat_app; CREATE ROLE nchat_scan_worker; CREATE ROLE nchat_scan_verifier; CREATE ROLE nchat_receipt_api LOGIN IN ROLE nchat_file_ingest; CREATE ROLE nchat_receipt_scanner LOGIN IN ROLE nchat_scan_worker; CREATE ROLE nchat_receipt_preview LOGIN IN ROLE nchat_app; CREATE ROLE nchat_receipt_verifier LOGIN IN ROLE nchat_scan_verifier;'
 fi
 docker exec "$PG_NAME" bash -c 'set -e; shopt -s nullglob; for schema in auth chat files notifications; do
  for f in /repo/migrations/$schema/*.up.sql; do psql -q -U nchat_migrator -d nchat_scan_test -v ON_ERROR_STOP=1 -f "$f"; done; done' >/dev/null
 docker exec "$PG_NAME" psql -q -U postgres -d nchat_scan_test -v ON_ERROR_STOP=1 -f /repo/grant-runtime.sql
 # Explicit synthetic-only activation. No operational policy/cluster is accessed.
 docker exec "$PG_NAME" psql -q -U nchat_migrator -d nchat_scan_test -v ON_ERROR_STOP=1 -c \
  "UPDATE files.signature_policy SET enabled=true,max_age_seconds=31536000,approval_reference='isolated-D-fixture-only'; UPDATE files.scan_queue_policy SET enabled=true,approval_reference='isolated-D-fixture-only';"
 if [[ -n "${CLAMAV_EFFICACY_COVERAGE_PROFILE:-}" ]]; then
  coverage_test=(-test.coverprofile="/coverage/postgres-$version.out")
 fi
 server="$(docker exec "$PG_NAME" psql -XAtq -U postgres -d nchat_scan_test -c 'SHOW server_version')"
 if [[ "${1:-}" == --receipts ]]; then
  echo "==> Efficacy Guardian + verifier binary + SeaweedFS HTTPS: PostgreSQL $server"
 else
  echo "==> Efficacy real engine + B/C + runtime role + HTTP: PostgreSQL $server"
 fi
 docker run --rm --pull=never "${test_network[@]}" --user 100:101 --memory 3g --cpus 2 --pids-limit 64 \
  --cap-drop ALL --security-opt no-new-privileges --read-only "${coverage_docker[@]}" "${filer_mounts[@]}" \
  --tmpfs /tmp:rw,noexec,nosuid,size=2g,uid=100,gid=101,mode=700 \
  --mount "type=bind,source=$TASK_DIR/runner,target=/test,readonly" \
  --mount "type=bind,source=$ROOT/services/file-service/internal/filepolicy/testdata,target=/corpus,readonly" \
  --mount "type=volume,source=$SOCKET_VOLUME,target=/pgsocket,readonly" \
  -e NCHAT_D_EFFICACY_TEST=owned-network-none -e NCHAT_D_BENCHMARK="${NCHAT_D_BENCHMARK:-false}" --entrypoint /test/http.test "$IMAGE" \
  -test.run "$TEST" -test.v -test.timeout 180s "${coverage_test[@]}"
 docker rm -f -v "$PG_NAME" >/dev/null; PG_NAME=""
 docker volume rm "$SOCKET_VOLUME" >/dev/null; SOCKET_VOLUME=""
done

if [[ -n "${CLAMAV_EFFICACY_COVERAGE_PROFILE:-}" ]]; then
 mkdir -p "$(dirname "$CLAMAV_EFFICACY_COVERAGE_PROFILE")"
 profiles=()
 for version in $NCHAT_PG_VERSIONS; do profiles+=("$TASK_DIR/coverage/postgres-$version.out"); done
 if (( ${#verifier_coverage[@]} )); then
  verifier_profile="$TASK_DIR/coverage/verifier.out"
  go tool covdata textfmt -i="$TASK_DIR/coverage/verifier" -o="$verifier_profile"
  awk 'NR>1 && $3>0 {found=1} END {exit found ? 0 : 1}' "$verifier_profile"
  # The module threshold excludes command packages.
  awk '$1 !~ /\/cmd\//' "$verifier_profile" > "$verifier_profile.filtered"
  profiles+=("$verifier_profile.filtered")
 fi
 awk -f "$ROOT/scripts/ci/merge-go-coverprofiles.awk" "${profiles[@]}" > "$CLAMAV_EFFICACY_COVERAGE_PROFILE"
fi
