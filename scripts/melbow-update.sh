#!/usr/bin/env bash
# Fetch the upstream melbow engine and show how it differs from this Workers port.
set -euo pipefail

UPSTREAM_URL="https://github.com/80HD-0/melbow.git"

if ! git remote get-url melbow >/dev/null 2>&1; then
  echo "Adding melbow remote..."
  git remote add melbow "$UPSTREAM_URL"
fi

echo "Fetching melbow master..."
git fetch --prune melbow master

echo
echo "Latest upstream commits:"
git log --oneline -5 melbow/master

echo
echo "Ported-file drift (upstream -> this repo):"
while IFS='|' read -r upstream local; do
  [ -z "$upstream" ] && continue
  if git cat-file -e "melbow/master:${upstream}" 2>/dev/null; then
    echo
    echo "  ${upstream}  ->  ${local}"
    git diff --stat "melbow/master:${upstream}" "${local}" || true
  fi
done <<'EOF'
bot.js|src/gateway.js
common.js|src/melbow/common.js
updatecommands.js|scripts/register-commands.mjs
configexample.json|melbow.config.json
EOF

cat <<'EOF'

The slash commands in commands/utility/*.js were merged into
src/melbow/commands.js. Compare them with:

  git show melbow/master:commands/utility/help.js
  git diff melbow/master:commands src/melbow/commands.js

Review the diffs, port what you want, then commit. Updating the remote does
not change this repo until you edit the ported files.
EOF
