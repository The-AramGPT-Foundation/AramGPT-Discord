#!/usr/bin/env bash
# Melbow release helper for this Workers port.
#
#   npm run melbow:update            Show drift between the pinned release and this port
#   npm run melbow:check             Show pinned vs latest release
#   npm run melbow:preview -- 1.2    Show what changed between pinned and 1.2
#   npm run melbow:bump -- 1.2       Move the pin to 1.2 (does not port code)
#
# Override the pinned version with MELBOW_VERSION for a one-off command.
set -euo pipefail

UPSTREAM_URL="https://github.com/80HD-0/melbow.git"
CONFIG="melbow.config.json"
COMMAND="${1:-drift}"
TARGET="${2:-}"

if ! git remote get-url melbow >/dev/null 2>&1; then
  echo "Adding melbow remote..."
  git remote add melbow "$UPSTREAM_URL"
fi

pinned_version() {
  node -e "process.stdout.write(require('./${CONFIG}').engineVersion)"
}

latest_version() {
  git ls-remote --tags --refs "$UPSTREAM_URL" \
    | sed 's#.*refs/tags/##' \
    | grep -E '^v?[0-9]' \
    | sort -V \
    | tail -1
}

fetch_release() {
  local version="$1"
  local ref="refs/tags/melbow-${version}"

  if ! git fetch --force --quiet melbow "+refs/tags/${version}:${ref}" 2>/dev/null; then
    echo "Could not find melbow tag ${version}." >&2
    echo "Available tags:" >&2
    git ls-remote --tags --refs "$UPSTREAM_URL" | sed 's#.*refs/tags/##' | sort -V >&2
    exit 1
  fi

  printf '%s' "$ref"
}

show_release_changes() {
  local from="$1"
  local to="$2"

  if [ "$from" = "$to" ]; then
    echo "Already at melbow ${to}."
    return
  fi

  local from_ref to_ref
  from_ref="$(fetch_release "$from")"
  to_ref="$(fetch_release "$to")"

  echo
  echo "Commits in melbow ${to} since ${from}:"
  git --no-pager log --oneline "${from_ref}..${to_ref}" || true

  echo
  echo "Changed upstream files:"
  git --no-pager diff --stat "${from_ref}" "${to_ref}" -- ':!node_modules' || true

  echo
  echo "Full upstream diff:"
  git --no-pager diff "${from_ref}" "${to_ref}" -- ':!node_modules' || true
}

show_port_drift() {
  local version="$1"
  local ref
  ref="$(fetch_release "$version")"

  echo
  echo "Ported-file drift (melbow ${version} -> this repo):"
  while IFS='|' read -r upstream local; do
    [ -z "$upstream" ] && continue
    if git cat-file -e "${ref}:${upstream}" 2>/dev/null; then
      echo
      echo "  ${upstream}  ->  ${local}"
      git --no-pager diff --stat "${ref}:${upstream}" "${local}" || true
    fi
  done <<'EOF'
bot.js|src/gateway.js
common.js|src/melbow/common.js
updatecommands.js|scripts/register-commands.mjs
configexample.json|melbow.config.json
EOF

  cat <<EOF

Slash commands from commands/utility/*.js were merged into
src/melbow/commands.js. Compare them with:

  git show ${ref}:commands/utility/help.js
  git --no-pager diff ${ref}:commands src/melbow/commands.js
EOF
}

case "$COMMAND" in
  check)
    pinned="$(pinned_version)"
    latest="$(latest_version)"
    echo "Pinned: ${pinned}"
    echo "Latest: ${latest}"

    if [ "$pinned" = "$latest" ]; then
      echo "Up to date."
    else
      echo
      echo "A newer melbow release is available: ${latest}"
      show_release_changes "$pinned" "$latest"
      echo
      echo "When ready to move the pin:"
      echo "  npm run melbow:bump -- ${latest}"
    fi
    ;;

  preview)
    pinned="$(pinned_version)"
    to="${TARGET:-$(latest_version)}"
    echo "Pinned: ${pinned}"
    show_release_changes "$pinned" "$to"
    ;;

  bump)
    pinned="$(pinned_version)"
    to="${TARGET:-$(latest_version)}"

    if [ "$pinned" = "$to" ]; then
      echo "Already pinned to melbow ${to}."
      exit 0
    fi

    show_release_changes "$pinned" "$to"

    node - "$to" <<'NODE'
const fs = require("fs");
const path = "melbow.config.json";
const config = JSON.parse(fs.readFileSync(path, "utf8"));
config.engineVersion = process.argv[2];
fs.writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
NODE

    echo
    echo "Pinned ${CONFIG} to melbow ${to}."
    echo "Next: port the changes above into src/, then run npm run build."
    echo "The pin does not change bot behavior until the ported code is updated."
    ;;

  drift|update|*)
    version="${MELBOW_VERSION:-$(pinned_version)}"
    latest="$(latest_version)"

    echo "Pinned: ${version}"
    echo "Latest: ${latest}"

    show_port_drift "$version"

    if [ "${version}" != "${latest}" ]; then
      echo
      echo "A newer release exists. See what changed with:"
      echo "  npm run melbow:preview -- ${latest}"
    fi

    cat <<'EOF'

Review the diffs, port what you want, then commit. Fetching a release does
not change this repo until you edit the ported files.
EOF
    ;;
esac
