#!/usr/bin/env bash
# Release a version of Open Ship. The repository does not use GitHub Actions: run this script on your own computer, on
# the commit to release, with a clean work tree.
# The script checks that package.json has the version, that docs/releases/<version>.md exists, and that the gh token
# can write packages. It runs scripts/ci.sh, builds the image for linux/amd64 and linux/arm64, and pushes
# ghcr.io/kstulgys/open-ship:<version> and :latest. Then it tags v<version>, pushes the tag and makes the GitHub release
# with the release notes. The image goes first: the fly and hetzner hosts of a tag run the image of its version.
# When a check, CI or the image push fails, it tags nothing.
# The push signs in to ghcr.io with the gh token, and signs out at the end.
# Usage: scripts/release.sh <version>             (checks, CI, image, tag, GitHub release)
#        scripts/release.sh --dry-run <version>   (checks, CI and the image build; pushes nothing and tags nothing)
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
	echo "Usage: scripts/release.sh [--dry-run] <version>" >&2
	exit 2
}

dry_run=0
if [ "${1:-}" = --dry-run ]; then
	dry_run=1
	shift
fi
[ $# = 1 ] && [ -n "$1" ] || usage
version=$1
notes=docs/releases/$version.md
image=ghcr.io/kstulgys/open-ship
platforms=linux/amd64,linux/arm64

package_version=$(grep -o '"version": *"[^"]*"' package.json | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
if [ "$package_version" != "$version" ]; then
	echo "package.json has version $package_version, not $version. Nothing was pushed or tagged." >&2
	exit 1
fi
if [ ! -f "$notes" ]; then
	echo "$notes does not exist. Write the release notes first. Nothing was pushed or tagged." >&2
	exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
	echo "The work tree has changes. Commit them first. Nothing was pushed or tagged." >&2
	exit 1
fi

# ghcr.io takes a push only from a token with the write:packages scope. GitHub names the scopes of a classic token in
# the X-OAuth-Scopes header.
scopes=$(gh api -i user 2>/dev/null | tr -d '\r' | grep -i '^x-oauth-scopes:' | cut -d: -f2- || true)
if ! printf '%s\n' "$scopes" | tr ',' '\n' | tr -d ' ' | grep -qx 'write:packages'; then
	message="The gh token has no write:packages scope, so the push to ghcr.io would fail. Run: gh auth refresh -s write:packages"
	if [ "$dry_run" = 0 ]; then
		echo "$message" >&2
		echo "Nothing was pushed or tagged." >&2
		exit 1
	fi
	echo "--dry-run: $message" >&2
fi

if ! bash scripts/ci.sh; then
	echo "scripts/ci.sh failed. Nothing was pushed or tagged." >&2
	exit 1
fi

if [ "$dry_run" = 1 ]; then
	docker buildx build --platform "$platforms" --tag "$image:$version" --tag "$image:latest" .
	echo "--dry-run: CI passed, and $image:$version builds for linux/amd64 and linux/arm64. Nothing was pushed or tagged."
	exit 0
fi

# docker login keeps the token in the Docker credential store, so the script signs out when it ends.
trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
gh auth token | docker login ghcr.io -u "$(gh api user --jq .login)" --password-stdin
if ! docker buildx build --platform "$platforms" --tag "$image:$version" --tag "$image:latest" --push .; then
	echo "The push of $image:$version failed. Nothing was tagged." >&2
	exit 1
fi
git tag -a "v$version" -m "Open Ship $version"
git push origin "v$version"
gh release create "v$version" --title "Open Ship $version" --notes-file "$notes"
echo "Released v$version: $image:$version, $image:latest and the GitHub release."
