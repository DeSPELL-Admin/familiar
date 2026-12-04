#!/usr/bin/env bash
# Put the server's secrets and settings on the VM as ~/familiar/server.env (mode 600) and restart the server with them.
#
#   scripts/put-server-env.sh <local env file>
#
# The file holds the server names from .env.example (not the web ones, not the testnet deployer key). It goes over
# ssh stdin; nothing is printed. Settings: DEPLOY_HOST (default familiar-dev), DEPLOY_DIR (default familiar).
set -euo pipefail

src="${1:?usage: scripts/put-server-env.sh <local env file>}"
host="${DEPLOY_HOST:-familiar-dev}"
dir="${DEPLOY_DIR:-familiar}"
[ -f "$src" ] || { echo "not a file: $src" >&2; exit 1; }

ssh "$host" "set -e; umask 077; mkdir -p ~/$dir
  cat > ~/$dir/server.env.new
  chmod 600 ~/$dir/server.env.new
  mv ~/$dir/server.env.new ~/$dir/server.env" < "$src"
echo "copied $(grep -cE '^[A-Za-z_][A-Za-z0-9_]*=.' "$src" || true) set names to $host:~/$dir/server.env"

if ssh "$host" "[ -f ~/$dir/src/deploy/compose.yaml ]"; then
  # `up` recreates the server container because its environment changed; web and Caddy stay as they are.
  ssh "$host" "cd ~/$dir/src && docker compose -f deploy/compose.yaml up -d server"
else
  echo "not deployed yet; run scripts/deploy-vm.sh"
fi
