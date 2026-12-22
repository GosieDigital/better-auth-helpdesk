#!/usr/bin/env bash
# Everything that must be true before publish.yml may go on. Reports all problems at once.
# Reads: VERSION (typed by the person), ENABLED (repository variable), GITHUB_REF, GITHUB_REPOSITORY, GH_TOKEN.
set -euo pipefail
cd "$(dirname "$0")/.."

actual=$(bun -p 'require("./package.json").version')
failed=0
require() {
  local description=$1
  shift
  if "$@"; then echo "ok: $description"; else
    echo "::error::Not true: $description"
    failed=1
  fi
}
# Any failure to read the environment counts as "not protected".
environment=$(gh api "repos/${GITHUB_REPOSITORY:-}/environments/npm" 2>/dev/null) || environment='{}'
environment_has() { [ "$(jq -r "$1" <<<"$environment" 2>/dev/null)" = true ]; }
no_changesets() { [ -z "$(find .changeset -name '*.md' ! -name README.md)" ]; }

require "publishing is switched on (repository variable NPM_PUBLISH_ENABLED is \"true\")" \
  [ "${ENABLED:-}" = true ]
require "the workflow runs on main" [ "${GITHUB_REF:-}" = refs/heads/main ]
require "the typed version is the one in package.json ($actual)" [ "${VERSION:-}" = "$actual" ]
require "CHANGELOG.md has the heading \"## $actual\"" grep -qxF "## $actual" CHANGELOG.md
require "no changesets are pending (merge the release pull request, and delete leftover empty ones)" no_changesets
require "the GitHub environment \"npm\" has required reviewers" environment_has \
  'any(.protection_rules[]?; .type == "required_reviewers" and (.reviewers | length) > 0)'
require "the GitHub environment \"npm\" is limited to certain branches" environment_has \
  '.deployment_branch_policy != null'
exit "$failed"
