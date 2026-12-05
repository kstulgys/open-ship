#!/usr/bin/env bash
# Release a version of Open Ship. The repository does not use GitHub Actions: run this script on your own computer, on
# the commit to release, with a clean work tree. An Operator deploys a release from its tag with `bun alchemy deploy`, so
# a release publishes no image and no package.
# The script checks that package.json has the version and that docs/releases/<version>.md exists, runs scripts/ci.sh,
# then tags v<version>, pushes the tag and makes the GitHub release with the release notes. When a check or CI fails, it
# tags nothing.
# Usage: scripts/release.sh <version>             (checks, CI, tag, push, GitHub release)
#        scripts/release.sh --no-push <version>   (checks and CI only)
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
	echo "Usage: scripts/release.sh [--no-push] <version>" >&2
	exit 2
}

push=1
if [ "${1:-}" = --no-push ]; then
	push=0
	shift
fi
[ $# = 1 ] && [ -n "$1" ] || usage
version=$1
notes=docs/releases/$version.md

package_version=$(grep -o '"version": *"[^"]*"' package.json | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
if [ "$package_version" != "$version" ]; then
	echo "package.json has version $package_version, not $version. Nothing was tagged." >&2
	exit 1
fi
if [ ! -f "$notes" ]; then
	echo "$notes does not exist. Write the release notes first. Nothing was tagged." >&2
	exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
	echo "The work tree has changes. Commit them first. Nothing was tagged." >&2
	exit 1
fi

if ! bash scripts/ci.sh; then
	echo "scripts/ci.sh failed. Nothing was tagged." >&2
	exit 1
fi

if [ "$push" = 0 ]; then
	echo "--no-push: CI passed for $version. Nothing was tagged."
	exit 0
fi
git tag -a "v$version" -m "Open Ship $version"
git push origin "v$version"
gh release create "v$version" --title "Open Ship $version" --notes-file "$notes"
echo "Released v$version."
