#!/usr/bin/env bash
# Local CI for Open Ship. The repository does not use GitHub Actions: run this script before you push.
# It installs the dependencies, checks the types, runs the tests, then runs the deploy smoke test of the Instance stack on
# Docker.
# Usage: scripts/ci.sh            (needs Bun 1.4.5 or later, Docker, curl and openssl)
#        SKIP_SMOKE=1 scripts/ci.sh   (no Docker: only the install, typecheck and test steps; needs only Bun)
#        SKIP_IMAGE=1 is the name from before 0.4.0, when the last step built an image. It still works.
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n== %s\n' "$*"; }

step "bun install"
bun install --frozen-lockfile
step "typecheck"
bun run typecheck
step "test"
bun run test

if [ "${SKIP_SMOKE:-${SKIP_IMAGE:-}}" = 1 ]; then
	echo "SKIP_SMOKE=1: the deploy smoke test of the Instance stack did not run."
	exit 0
fi

step "deploy the Instance stack on Docker, check its health check and a signed webhook, then destroy it"
bash test/stack/smoke.sh

step "CI passed"
