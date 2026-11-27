#!/usr/bin/env bash
# Start the Open Ship image the way the hosting guide does, with the example Instance config and environment.
# Check that it serves webhooks, runs as a non-root user and writes only to /data. Then back up the data volume,
# restore it to a new volume and start a new container on the copy, as the guide's restore procedure does.
# Usage: test/image/smoke.sh [image]   (run from the repository root; needs Docker and curl)
set -euo pipefail

image=${1:-open-ship}
# Each run has its own container and volume names and a free host port, so two runs at the same time do not collide.
run_id=$$-$RANDOM
first=open-ship-smoke-$run_id
second=open-ship-smoke-restored-$run_id
volume=open-ship-smoke-data-$run_id
restored=open-ship-smoke-restored-data-$run_id
port=""
backup_dir=""

cleanup() {
	docker rm -f "$first" "$second" >/dev/null 2>&1 || true
	docker volume rm -f "$volume" "$restored" >/dev/null 2>&1 || true
	rm -rf "$backup_dir"
}
trap cleanup EXIT
cleanup
backup_dir=$(mktemp -d)

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

# Wait until the container answers an unsigned webhook with 401, which means the Instance serves webhooks.
wait_for_instance() {
	local name=$1 code=""
	for _ in $(seq 1 60); do
		code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/webhooks/github" \
			-H 'x-github-event: ping' -H 'x-github-delivery: smoke' -H 'x-hub-signature-256: sha256=00' -d '{}' || true)
		[ "$code" = 401 ] && return 0
		[ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
		sleep 1
	done
	docker logs "$name" >&2 || true
	fail "$name did not serve webhooks (last HTTP status: ${code:-none})"
}

start() {
	local name=$1 vol=$2
	docker run -d --name "$name" --read-only -p "127.0.0.1::3000" \
		--env-file open-ship.example.env -v "$vol:/data" "$image" >/dev/null
	port=$(docker port "$name" 3000/tcp | head -n 1)
	port=${port##*:}
	wait_for_instance "$name"
}

echo "--- Put the example Instance config on the data volume"
docker volume create "$volume" >/dev/null
docker run --rm -v "$volume:/data" --entrypoint cp "$image" /app/open-ship.example.yml /data/open-ship.yml

echo "--- Start the image with the example config and environment, with a read-only root file system"
start "$first" "$volume"
uid=$(docker exec "$first" id -u)
[ "$uid" != 0 ] || fail "the Instance runs as root"
echo "runs as uid $uid"
docker exec "$first" test -s /data/state.sqlite || fail "no /data/state.sqlite"
[ -z "$(docker diff "$first")" ] || fail "the container wrote outside /data: $(docker diff "$first")"

echo "--- Back up the data volume (offline) and restore it to a new volume"
docker stop "$first" >/dev/null
docker run --rm -v "$volume:/data:ro" -v "$backup_dir:/backup" alpine \
	tar czf /backup/open-ship-data.tgz -C /data .
docker rm "$first" >/dev/null
docker volume create "$restored" >/dev/null
docker run --rm -v "$restored:/data" -v "$backup_dir:/backup:ro" alpine \
	tar xzpf /backup/open-ship-data.tgz -C /data

echo "--- Start a new container on the restored volume"
start "$second" "$restored"
docker exec "$second" test -s /data/state.sqlite || fail "the restored volume has no state.sqlite"
echo "OK"
