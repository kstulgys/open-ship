#!/usr/bin/env bash
# The deploy smoke test of the Instance stack on Docker: deploy the Docker option with `bun alchemy deploy` and the
# example Instance config, check the health check through a node of the pool, send one signed webhook and one unsigned
# webhook, then destroy the stack and check that no service, volume or network of it is left.
# Usage: test/stack/smoke.sh   (run from the repository root; needs Bun, Docker, curl and openssl)
#        DOCKER_BIN=test/stack/fake-docker FAKE_DOCKER_STATE=<folder> test/stack/smoke.sh   (no Docker: the fake CLI)
# The Docker engine must be in swarm mode. When it is not, the script runs `docker swarm init` and leaves the swarm at
# the end.
set -euo pipefail

# Alchemy runs the CLI that DOCKER_BIN names, and so does this script.
docker=${DOCKER_BIN:-docker}

stage=smoke-$$-$RANDOM
folder=$(mktemp -d)
webhook_secret=smoke-webhook-secret-$RANDOM
joined_swarm=""

free_port() {
	local port
	while :; do
		port=$((20000 + RANDOM % 20000))
		# The control plane takes three ports from its port on.
		if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && ! (exec 3<>"/dev/tcp/127.0.0.1/$((port + 1))") 2>/dev/null && ! (exec 3<>"/dev/tcp/127.0.0.1/$((port + 2))") 2>/dev/null; then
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
export OPEN_SHIP_RIVET_PORT=$(free_port)
export ANTHROPIC_API_KEY=smoke-model-key GITHUB_APP_PRIVATE_KEY=smoke-app-key GITHUB_WEBHOOK_SECRET=$webhook_secret
url=http://127.0.0.1:$OPEN_SHIP_PORT

cleanup() {
	bun alchemy destroy --stage "$stage" --yes --no-input >"$folder/destroy-on-exit.log" 2>&1 || cat "$folder/destroy-on-exit.log" >&2
	[ -z "$joined_swarm" ] || "$docker" swarm leave --force >/dev/null 2>&1 || true
	rm -rf "$folder"
}
trap cleanup EXIT

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

if [ "$("$docker" info --format '{{.Swarm.LocalNodeState}}')" != active ]; then
	echo "--- Put the Docker engine in swarm mode"
	"$docker" swarm init --advertise-addr 127.0.0.1 >/dev/null
	joined_swarm=1
fi

echo "--- bun alchemy deploy --stage $stage"
bun alchemy deploy --stage "$stage" --yes --no-input >"$folder/deploy.log" 2>&1 || { cat "$folder/deploy.log" >&2; fail "the deploy failed"; }

echo "--- Wait for the health check to answer through a node of the pool"
health=""
for _ in $(seq 1 120); do
	health=$(curl -s -m 10 -w ' %{http_code}' "$url/healthz" || true)
	[ "$health" = '{"status":"ok"} 200' ] && break
	sleep 1
done
[ "$health" = '{"status":"ok"} 200' ] || { "$docker" service ls --filter "label=alchemy::stage=$stage" >&2; fail "/healthz answered: $health"; }
echo "/healthz: $health"

echo "--- Send a signed webhook and an unsigned one"
repository='{"id":1000,"name":"app","full_name":"acme/app","owner":{"login":"acme","type":"Organization"},"private":true}'
user='{"login":"alice","type":"User"}'
body='{"action":"opened","number":1,"pull_request":{"number":1,"title":"Smoke","body":"","draft":false,"state":"open","user":'$user',"head":{"ref":"smoke","sha":"'$(printf '1%.0s' $(seq 40))'","repo":'$repository'},"base":{"ref":"main","sha":"'$(printf '2%.0s' $(seq 40))'","repo":'$repository'}},"repository":'$repository',"installation":{"id":42},"sender":'$user'}'
signature=sha256=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$webhook_secret" | sed 's/^.*= //')
post() {
	curl -s -o /dev/null -w '%{http_code}' -X POST "$url/webhooks/github" -H 'content-type: application/json' \
		-H 'x-github-event: pull_request' -H "x-github-delivery: smoke-$RANDOM" -H "x-hub-signature-256: $1" -d "$body"
}
signed=$(post "$signature")
[ "$signed" = 202 ] || fail "the signed webhook got HTTP $signed, not 202"
unsigned=$(post sha256=00)
[ "$unsigned" = 401 ] || fail "the unsigned webhook got HTTP $unsigned, not 401"
echo "signed: $signed, unsigned: $unsigned"

echo "--- bun alchemy destroy --stage $stage"
bun alchemy destroy --stage "$stage" --yes --no-input >"$folder/destroy.log" 2>&1 || { cat "$folder/destroy.log" >&2; fail "the destroy failed"; }
left=$("$docker" service ls -q --filter "label=alchemy::stage=$stage"; "$docker" volume ls -q --filter "label=alchemy::stage=$stage"; "$docker" network ls -q --filter "label=alchemy::stage=$stage")
[ -z "$left" ] || fail "the destroy left these Docker objects: $left"
echo "OK"
