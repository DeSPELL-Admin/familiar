#!/usr/bin/env bash
# Deploy Familiar (server, web, Caddy) to the GCP VM with Docker compose.
#
#   scripts/deploy-vm.sh [git-ref]        # default HEAD; only committed files are sent
#
# Sends `git archive <ref>` over ssh to ~/familiar/src on the VM, builds both images there and restarts what changed.
# Secrets stay on the VM in ~/familiar/server.env (put there with scripts/put-server-env.sh); they are never in the
# archive, the images or this script. Settings: DEPLOY_HOST (ssh host, default familiar-dev), DEPLOY_DIR (folder in
# the VM user's home, default familiar).
set -euo pipefail

host="${DEPLOY_HOST:-familiar-dev}"
dir="${DEPLOY_DIR:-familiar}"
ref="${1:-HEAD}"

repo="$(git rev-parse --show-toplevel)"
sha="$(git -C "$repo" rev-parse --verify "$ref^{commit}")"
if [ "$ref" = "HEAD" ] && [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
  echo "note: uncommitted changes are not deployed (only $sha is)" >&2
fi

echo "==> sending ${sha:0:9} to $host:~/$dir/src"
git -C "$repo" archive --format=tar "$sha" | ssh "$host" "set -e
  mkdir -p ~/$dir
  rm -rf ~/$dir/src.new && mkdir ~/$dir/src.new
  tar -x -C ~/$dir/src.new
  echo $sha > ~/$dir/src.new/REVISION
  rm -rf ~/$dir/src && mv ~/$dir/src.new ~/$dir/src"

echo "==> building and starting on $host"
ssh "$host" "set -e
  cd ~/$dir/src
  [ -f ~/$dir/server.env ] || echo 'note: ~/$dir/server.env is missing; the server starts with every optional part off' >&2
  site=()
  [ -f ~/$dir/site.env ] && site=(--env-file ~/$dir/site.env)
  docker compose -f deploy/compose.yaml \"\${site[@]}\" up -d --build --remove-orphans
  docker image prune -f >/dev/null
  docker compose -f deploy/compose.yaml ps"

echo "==> waiting for server and web to report healthy"
for _ in $(seq 1 45); do
  status="$(ssh "$host" "cd ~/$dir/src && docker compose -f deploy/compose.yaml ps --format '{{.Service}}={{.Health}}'" | sort | tr '\n' ' ')"
  case "$status" in
    *server=healthy*web=healthy*) break ;;
  esac
  sleep 2
done
echo "    $status"

echo "==> GET /health through Caddy"
ssh "$host" "set -e
  site=\$(sed -n 's/^SITE_ADDRESS=//p' ~/$dir/site.env 2>/dev/null | tr -d '\"' || true)
  if [ -n \"\$site\" ]; then
    curl -fsS --resolve \"\$site:443:127.0.0.1\" \"https://\$site/health\"
  else
    curl -fsS http://127.0.0.1/health
  fi
  echo" || {
  echo "health check failed; logs: ssh $host 'cd ~/$dir/src && docker compose -f deploy/compose.yaml logs --tail 100'" >&2
  exit 1
}
echo "deployed ${sha:0:9}"
