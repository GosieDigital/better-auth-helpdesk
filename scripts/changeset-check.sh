#!/usr/bin/env bash
# Fails when users would notice a change and no changeset describes it. Changesets checks src/;
# the parts of package.json that reach users are compared here, because its file patterns cannot
# tell them from scripts and development dependencies. Usage: changeset-check.sh <base commit>
set -euo pipefail
cd "$(dirname "$0")/.."
base=$1

if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "::error::Unknown base commit: $base"
  exit 1
fi
if ! git cat-file -e "$base:package.json" 2>/dev/null; then
  echo "First import of the package: 0.0.1 needs no changeset."
  exit 0
fi

bunx changeset status --since="$base"

public_fields() {
  git show "$1:package.json" | bun -e '
    const p = await Bun.stdin.json();
    const { dependencies, peerDependencies, peerDependenciesMeta, optionalDependencies, exports, engines } = p;
    console.log(JSON.stringify({ dependencies, peerDependencies, peerDependenciesMeta, optionalDependencies, exports, engines }));'
}
before=$(public_fields "$base")
after=$(public_fields HEAD)
added=$(git diff --name-only --diff-filter=A "$base" HEAD -- '.changeset/*.md')
if [ "$before" != "$after" ] && [ -z "$added" ]; then
  echo "::error::package.json changes dependencies, exports or engines. Add a changeset: bun run changeset"
  exit 1
fi
