#!/usr/bin/env bash
# Fetch a pinned melbow engine release and show how it differs from this Workers port.
set -euo pipefail

UPSTREAM_URL="https://github.com/80HD-0/melbow.git"
VERSION="${MELBOW_VERSION:-$(node -e "process.stdout.write(require('./melbow.config.json').engineVersion)")}"

if ! git remote get-url melbow >/dev/null 2>&1; then
  echo "Adding melbow remote..."
  git remote add melbow "$UPSTREAM_URL"
fi

REF="refs/tags/melbow-${VERSION}"

echo "Fetching melbow ${VERSION}..."
if ! git fetch --force --prune melbow "+refs/tags/${VERSION}:${REF}" >/dev/null 2>&1; then
  echo "Could not find melbow tag ${VERSION}." >&2
  echo "Available tags:" >&2
  git ls-remote --tags melbow | sed 's#.*refs/tags/##' | grep -v '\^{}' >&2
  exit 1
fi

echo
echo "Pinned melbow release: ${VERSION}"
git log --oneline -5 "$REF"

echo
echo "Ported-file drift (${VERSION} -> this repo):"
while IFS='|' read -r upstream local; do
  [ -z "$upstream" ] && continue
  if git cat-file -e "${REF}:${upstream}" 2>/dev/null; then
    echo
    echo "  ${upstream}  ->  ${local}"
    git diff --stat "${REF}:${upstream}" "${local}" || true
  fi
done <<'EOF'
bot.js|src/gateway.js
common.js|src/melbow/common.js
updatecommands.js|scripts/register-commands.mjs
configexample.json|melbow.config.json
EOF

cat <<EOF

The slash commands in commands/utility/*.js were merged into
src/melbow/commands.js. Compare them with:

  git show ${REF}:commands/utility/help.js
  git diff ${REF}:commands src/melbow/commands.js

To check a different release, override the version:

  MELBOW_VERSION=1.0 npm run melbow:update

Review the diffs, port what you want, then commit. Fetching a release does
not change this repo until you edit the ported files.
EOF
