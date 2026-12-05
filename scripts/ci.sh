#!/usr/bin/env bash
# Local CI for Open Ship. The repository does not use GitHub Actions: run this script before you push.
# It installs the dependencies, checks that railway.json is valid JSON, checks the types, runs the tests, then checks compose.yaml, builds the image, runs the image smoke test,
# and runs the deploy smoke test of the Instance stack on Docker (`bun alchemy deploy` on a throwaway stage).
# Usage: scripts/ci.sh            (needs Bun 1.4.5 or later, Docker, curl and openssl)
#        SKIP_IMAGE=1 scripts/ci.sh   (no Docker: only the install, railway.json check, typecheck and test steps; needs only Bun)
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n== %s\n' "$*"; }

step "bun install"
bun install --frozen-lockfile
step "check railway.json"
bun -e 'JSON.parse(require("node:fs").readFileSync("railway.json", "utf8"))'
step "typecheck"
bun run typecheck
step "test"
bun run test

if [ "${SKIP_IMAGE:-}" = 1 ]; then
	echo "SKIP_IMAGE=1: the image steps did not run."
	exit 0
fi

step "check compose.yaml"
docker compose config -q
step "build the image"
docker build -t open-ship:ci .
step "start the image with the example Instance config, then back up and restore its data volume"
bash test/image/smoke.sh open-ship:ci
step "deploy the Instance stack on Docker, check its health check, webhooks and protected volume, then destroy it"
bash test/stack/smoke.sh

step "CI passed"
