#!/usr/bin/env bash
# Release the Open Ship image to the GitHub container registry. The repository does not use GitHub Actions:
# run this script on your own computer. It runs scripts/ci.sh, then builds the image for linux/amd64 and linux/arm64
# and pushes ghcr.io/<owner>/open-ship:<version> and ghcr.io/<owner>/open-ship:latest. When CI fails, it pushes nothing.
# After a push, it prints the steps that are still to do: the hosting docs, the tag and the Railway template.
# Before a push, sign in to ghcr.io with a token that has the write:packages scope (see "Prebuilt image" in docs/hosting.md).
# Usage: scripts/release.sh <owner> <version>              (CI, build, push)
#        scripts/release.sh --no-push <owner> <version>    (CI and build only, no push)
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
	echo "Usage: scripts/release.sh [--no-push] <owner> <version>" >&2
	exit 2
}

push=1
if [ "${1:-}" = --no-push ]; then
	push=0
	shift
fi
[ $# = 2 ] && [ -n "$1" ] && [ -n "$2" ] || usage
# ghcr.io takes only lowercase image names.
owner=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
version=$2
image=ghcr.io/$owner/open-ship

if ! bash scripts/ci.sh; then
	echo "scripts/ci.sh failed. Nothing was pushed." >&2
	exit 1
fi

platforms=linux/amd64,linux/arm64
if [ "$push" = 0 ]; then
	docker buildx build --platform "$platforms" --tag "$image:$version" --tag "$image:latest" .
	echo "--no-push: built $image:$version for linux/amd64 and linux/arm64. Nothing was pushed."
	exit 0
fi
docker buildx build --platform "$platforms" --tag "$image:$version" --tag "$image:latest" --push .
echo "Pushed $image:$version and $image:latest"
echo "Next: name $version in docs/hosting/*.md, tag v$version on that commit, and set the image of the Railway template to $image:$version."
