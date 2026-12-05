#!/usr/bin/env bash
# The deploy smoke test of the Instance stack on Docker. It deploys the docker host with `bun alchemy deploy` and the
# example Instance config on a throwaway stage, then checks:
#   - /healthz answers 200, a signed webhook gets 202 and an unsigned one gets 401;
#   - the process in the container reaches the Docker daemon of the machine through the socket, for the docker Sandbox
#     backend;
#   - the stack state holds no secret value in plain text;
#   - the stage is protected, so a destroy fails and leaves the container running, and a second deploy keeps the volume
#     and the files in it;
#   - once the stage is not protected, a destroy removes the container and the volume.
# Usage: test/stack/smoke.sh   (run from the repository root; needs Bun, Docker, curl and openssl)
set -euo pipefail

stage=smoke-$$-$RANDOM
folder=$(mktemp -d)
webhook_secret=smoke-webhook-secret-$RANDOM
model_key=smoke-model-key-$RANDOM
app_key=smoke-app-key-$RANDOM

free_port() {
	local port
	while :; do
		port=$((20000 + RANDOM % 20000))
		if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
			echo "$port"
			return
		fi
	done
}

export ALCHEMY_DIR="$folder/.alchemy"
export ALCHEMY_STATE_PASSPHRASE="smoke-passphrase-$RANDOM"
export OPEN_SHIP_HOST=docker
export OPEN_SHIP_CONFIG="$PWD/open-ship.example.yml"
export OPEN_SHIP_PORT=$(free_port)
export ANTHROPIC_API_KEY=$model_key GITHUB_APP_PRIVATE_KEY=$app_key GITHUB_WEBHOOK_SECRET=$webhook_secret
url=http://127.0.0.1:$OPEN_SHIP_PORT

alchemy() {
	local command=$1 protected=$2 log="$folder/$1-$RANDOM.log"
	OPEN_SHIP_PROTECTED_STAGES=$protected bun alchemy "$command" --stage "$stage" --yes --no-input >"$log" 2>&1 || {
		cat "$log" >&2
		return 1
	}
}

# Set once the first deploy starts, and empty again once the last destroy has removed the stage.
deployed=""
cleanup() {
	if [ -n "$deployed" ]; then
		{ alchemy deploy none && alchemy destroy none; } || echo "The cleanup of stage $stage failed: remove its Docker objects by hand." >&2
	fi
	rm -rf "$folder"
}
trap cleanup EXIT

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

objects() {
	docker ps -aq --filter "label=alchemy::stage=$stage"
	docker volume ls -q --filter "label=alchemy::stage=$stage"
}
container() { docker ps -q --filter "label=alchemy::stage=$stage"; }

wait_for_health() {
	local health=""
	for _ in $(seq 1 60); do
		health=$(curl -s -m 5 -w ' %{http_code}' "$url/healthz" || true)
		[ "$health" = '{"status":"ok"} 200' ] && break
		sleep 1
	done
	[ "$health" = '{"status":"ok"} 200' ] || { docker logs "$(container)" >&2 || true; fail "/healthz answered: $health"; }
	echo "/healthz: $health"
}

echo "--- bun alchemy deploy --stage $stage (protected)"
deployed=1
alchemy deploy "$stage" || fail "the deploy failed"
wait_for_health

echo "--- Send a signed webhook and an unsigned one"
# A ping: the Instance accepts it with no call to GitHub. A pull_request webhook makes the Instance ask GitHub for the
# installation of the Repo before it answers, and the example GitHub App does not exist.
body='{"zen":"Keep it logically awesome.","hook_id":1,"hook":{"type":"App","id":1,"events":["pull_request"]}}'
signature=sha256=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$webhook_secret" | sed 's/^.*= //')
post() {
	curl -s -o /dev/null -w '%{http_code}' -X POST "$url/webhooks/github" -H 'content-type: application/json' \
		-H 'x-github-event: ping' -H "x-github-delivery: smoke-$RANDOM" -H "x-hub-signature-256: $1" -d "$body"
}
signed=$(post "$signature")
[ "$signed" = 202 ] || fail "the signed webhook got HTTP $signed, not 202"
unsigned=$(post sha256=00)
[ "$unsigned" = 401 ] || fail "the unsigned webhook got HTTP $unsigned, not 401"
echo "signed: $signed, unsigned: $unsigned"

echo "--- Reach the Docker daemon from the container, as the docker Sandbox backend does"
daemon=$(docker exec "$(container)" docker version --format '{{.Server.Version}}') || fail "the container cannot use the Docker socket"
echo "the container reaches Docker $daemon"

echo "--- Look for the secret values in the stack state"
for secret in "$model_key" "$app_key" "$webhook_secret"; do
	! grep -rqF "$secret" "$ALCHEMY_DIR/state" || fail "the stack state holds a secret value in plain text"
done
echo "no secret value in $ALCHEMY_DIR/state"

echo "--- The stage is protected: destroy must fail, and a deploy must keep the volume"
volume=$(docker volume ls -q --filter "label=alchemy::stage=$stage")
[ -n "$volume" ] || fail "the deploy made no volume"
docker exec "$(container)" sh -c 'echo kept > /data/smoke-marker'
! alchemy destroy "$stage" 2>/dev/null || fail "the destroy of a protected stage did not fail"
[ "$(docker volume ls -q --filter "label=alchemy::stage=$stage")" = "$volume" ] || fail "the destroy of a protected stage removed the volume"
[ -n "$(container)" ] || fail "the destroy of a protected stage removed the container"
wait_for_health
GITHUB_WEBHOOK_SECRET=$webhook_secret-2 alchemy deploy "$stage" || fail "the second deploy failed"
wait_for_health
[ "$(docker volume ls -q --filter "label=alchemy::stage=$stage")" = "$volume" ] || fail "the second deploy replaced the volume"
[ "$(docker exec "$(container)" cat /data/smoke-marker)" = kept ] || fail "the file in the data folder is gone after the second deploy"
echo "the volume $volume and its files are kept"

echo "--- bun alchemy destroy --stage $stage (not protected)"
alchemy deploy none || fail "the deploy that removes the protection failed"
alchemy destroy none || fail "the destroy failed"
deployed=""
left=$(objects)
[ -z "$left" ] || fail "the destroy left these Docker objects: $left"
echo "OK"
