#!/usr/bin/env bash
# Put the server's secrets and settings on the VM as ~/familiar/server.env (mode 600) and restart the server with them.
#
#   scripts/put-server-env.sh <local env file>
#
# Only lines whose name appears in .env.example as a server setting are sent, over ssh stdin. Web names, HOST/PORT
# and anything else (a testnet deployer key, for one) stay behind. Values are never printed; left-out names are.
# Settings: DEPLOY_HOST (default familiar-dev), DEPLOY_DIR (default familiar).
set -euo pipefail

src="${1:?usage: scripts/put-server-env.sh <local env file>}"
host="${DEPLOY_HOST:-familiar-dev}"
dir="${DEPLOY_DIR:-familiar}"
[ -f "$src" ] || { echo "not a file: $src" >&2; exit 1; }

# Server names: every NAME= in .env.example, including the optional tuning names listed in its comments.
example="$(cd "$(dirname "$0")/.." && pwd)/.env.example"
allowed="$(grep -oE '\b[A-Z][A-Z0-9_]{2,}=' "$example" | tr -d '=' | sort -u |
  grep -vxE 'SERVER_URL|NEXT_PUBLIC_[A-Z0-9_]*|HOST|PORT' | tr '\n' ' ')"

# mode=keep prints the allowed lines; mode=skipped prints the names of the others.
pick() {
  awk -v allowed="$allowed" -v mode="$1" '
    BEGIN { n = split(allowed, a, " "); for (i = 1; i <= n; i++) ok[a[i]] = 1 }
    { line = $0; sub(/^[ \t]*export[ \t]+/, "", line) }
    match(line, /^[A-Za-z_][A-Za-z0-9_]*=/) {
      name = substr(line, 1, RLENGTH - 1)
      if (mode == "keep" && (name in ok)) print line
      if (mode == "skipped" && !(name in ok)) print name
    }' "$src"
}

pick keep | ssh "$host" "set -e; umask 077; mkdir -p ~/$dir
  cat > ~/$dir/server.env.new
  chmod 600 ~/$dir/server.env.new
  mv ~/$dir/server.env.new ~/$dir/server.env"
echo "copied $(pick keep | grep -c '=.' || true) set server names to $host:~/$dir/server.env"
skipped="$(pick skipped | tr '\n' ' ')"
[ -z "$skipped" ] || echo "left out (not server names in .env.example): $skipped"

if ssh "$host" "[ -f ~/$dir/src/deploy/compose.yaml ]"; then
  # `up` recreates the server container because its environment changed; web and Caddy stay as they are.
  ssh "$host" "cd ~/$dir/src && docker compose -f deploy/compose.yaml up -d server"
else
  echo "not deployed yet; run scripts/deploy-vm.sh"
fi
