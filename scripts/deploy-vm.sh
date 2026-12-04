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
compose="docker compose -f deploy/compose.yaml"
logs_hint="logs: ssh $host 'cd ~/$dir/src && $compose logs --tail 100'"

echo "==> sending ${sha:0:9} to $host:~/$dir/src"
# Synced in place (rsync --inplace) so the path and the Caddyfile's inode stay the same: Caddy bind-mounts that file.
# REVISION is written only after the containers are up, so it always names what is running.
git -C "$repo" archive --format=tar "$sha" | ssh "$host" "set -e
  mkdir -p ~/$dir/src
  rm -rf ~/$dir/src.new && mkdir ~/$dir/src.new
  tar -x -C ~/$dir/src.new
  if [ ! -f ~/$dir/src.new/deploy/compose.yaml ]; then
    rm -rf ~/$dir/src.new
    echo '${sha:0:9} has no deploy/compose.yaml; nothing changed on the VM' >&2
    exit 1
  fi
  sha256sum ~/$dir/src/deploy/Caddyfile 2>/dev/null | cut -d' ' -f1 > ~/$dir/caddyfile.before || true
  rsync -a --delete --inplace --exclude /REVISION ~/$dir/src.new/ ~/$dir/src/
  rm -rf ~/$dir/src.new"

echo "==> building and starting on $host"
ssh "$host" bash -s -- "$dir" <<'REMOTE'
set -euo pipefail
dir="$1"
cd ~/"$dir"/src
compose=(docker compose -f deploy/compose.yaml)
[ -f ~/"$dir"/server.env ] || echo "note: ~/$dir/server.env is missing; the server starts with every optional part off" >&2
[ -f ~/"$dir"/site.env ] && compose+=(--env-file ~/"$dir"/site.env)
running_caddy="$("${compose[@]}" ps -q caddy)"
"${compose[@]}" up -d --build --remove-orphans
# A changed Caddyfile does not recreate the container (same image and mount), so reload it in place.
if [ -n "$running_caddy" ] && [ "$(sha256sum deploy/Caddyfile | cut -d' ' -f1)" != "$(cat ~/"$dir"/caddyfile.before)" ]; then
  echo "Caddyfile changed: reloading Caddy"
  "${compose[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
fi
docker image prune -f >/dev/null
"${compose[@]}" ps
REMOTE

echo "==> waiting for server and web to report healthy"
healthy=""
for _ in $(seq 1 45); do
  status="$(ssh "$host" "cd ~/$dir/src && $compose ps --format '{{.Service}}={{.Health}}'" 2>/dev/null | sort | tr '\n' ' ' || true)"
  case "$status" in
    *server=healthy*web=healthy*) healthy=1; break ;;
  esac
  sleep 2
done
echo "    $status"
if [ -z "$healthy" ]; then
  echo "server or web did not become healthy; $logs_hint" >&2
  exit 1
fi

echo "==> GET /health and / through Caddy"
# Port 80 first: it answers whenever SITE_ADDRESS includes :80 (the default). With a domain only, HTTPS is checked,
# retried while the first certificate is being issued.
checked=""
for _ in $(seq 1 30); do
  if ssh "$host" bash -s -- "$dir" <<'REMOTE'
set -uo pipefail
dir="$1"
# The first address in SITE_ADDRESS, without scheme or port.
site="$(sed -n 's/^SITE_ADDRESS=//p' ~/"$dir"/site.env 2>/dev/null | tr -d '"' | cut -d, -f1 | tr -d ' ' |
  sed -e 's|^https\{0,1\}://||' -e 's|[:/].*||')"
ok() { # <label> <curl args...>: prints the status, succeeds only on 200 (a redirect is not an answer)
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' "${@:2}")"
  echo "    $1 $code"
  [ "$code" = 200 ]
}
if ok "http /health" http://127.0.0.1/health 2>/dev/null; then
  ok "http /" http://127.0.0.1/
elif [ -n "$site" ]; then
  ok "https://$site/health" --resolve "$site:443:127.0.0.1" "https://$site/health" &&
    ok "https://$site/" --resolve "$site:443:127.0.0.1" "https://$site/"
else
  exit 1
fi
REMOTE
  then
    checked=1
    break
  fi
  sleep 4
done
if [ -z "$checked" ]; then
  echo "Caddy did not serve /health and /; $logs_hint" >&2
  exit 1
fi

ssh "$host" "echo $sha > ~/$dir/src/REVISION"
echo "deployed ${sha:0:9}"
