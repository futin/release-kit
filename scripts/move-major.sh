#!/usr/bin/env bash
# Points the floating major tag (`v1` for `move-major.sh 1`) at the newest vMAJOR.MINOR.PATCH tag and force-pushes it to origin (README §Moving `v1`).
# Run from a clone of the repo; it fetches origin's tags itself, so the comparison is against what callers actually resolve. Idempotent: when the
# major tag already names that commit it pushes nothing. A pre-release (`v1.6.0-rc.1`) or another major's tag never counts, so `v2.0.0` leaves `v1`
# alone. The tag is lightweight and names the commit, not the version tag's annotation, the way `uses: …@v1` and `git checkout v1` read it.
set -euo pipefail

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: move-major.sh <major>   (e.g. move-major.sh 1)" >&2
  exit 2
fi
major="v$1"

git fetch -q --force --tags origin

latest=$(git tag -l "$major.*" --sort=-v:refname | grep -E "^$major\.[0-9]+\.[0-9]+$" | head -n 1 || true)
if [ -z "$latest" ]; then
  echo "no $major.x.y tag — $major left alone"
  exit 0
fi

target=$(git rev-parse "$latest^{commit}")
current=$(git rev-parse -q --verify "refs/tags/$major^{commit}" || true)
if [ "$current" = "$target" ]; then
  echo "$major already at $latest"
  exit 0
fi

git tag -f "$major" "$target" >/dev/null
git push -q -f origin "refs/tags/$major"
echo "$major: ${current:-none} -> $latest ($target)"
