#!/usr/bin/env bash
# Put the server's secrets on the VM as ~/familiar/server.env (mode 600) and restart the server with them.
#
#   scripts/put-server-env.sh [--as FROM=TO[,TO...]]... <env file>...
#
# The files are merged in order (a later file wins). --as renames a variable on the way, e.g.
#   --as CAPTURE_PRIVATE_KEY=SCORER_PRIVATE_KEY,HEDERA_OPERATOR_KEY,REPLAYER_PRIVATE_KEY
# hands the team's testnet key to the scorer, the HCS writer and the replayer (a bare 64-digit hex key gets its 0x).
# Only names that .env.example lists as server settings are sent, and only with a value: web names, HOST/PORT, empty
# lines and anything else (a deployer key, for one) stay behind, and so do names deploy/server-settings.env sets:
# the repository is where the VM's non-secret settings live, so a local development value cannot override them.
# Values go over ssh stdin and are never printed. Printed: how many names were sent, the names left out, and the
# names the live app needs that neither this file nor deploy/server-settings.env sets.
# Settings: DEPLOY_HOST (default familiar-dev), DEPLOY_DIR (default familiar).
set -euo pipefail

usage="usage: scripts/put-server-env.sh [--as FROM=TO[,TO...]]... <env file>..."
host="${DEPLOY_HOST:-familiar-dev}"
dir="${DEPLOY_DIR:-familiar}"
repo="$(cd "$(dirname "$0")/.." && pwd)"

# What the live app needs set (by the files given here or by deploy/server-settings.env).
needed="ANTHROPIC_API_KEY AGENT_WALLET_MNEMONIC SCORER_PRIVATE_KEY HEDERA_OPERATOR_KEY REPLAYER_PRIVATE_KEY
  COUNCIL_MODEL HEDERA_REPLAY_POOL HEDERA_VAULT_FACTORY HEDERA_ACCOUNT_ID HEDERA_TOPIC_ID REPLAYER_ENABLED"
needed="$(echo $needed)" # one line for awk -v

renames=""
files=()
while [ $# -gt 0 ]; do
  case "$1" in
    --as)
      [[ "${2:-}" =~ ^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z_][A-Za-z0-9_,]*$ ]] || { echo "$usage" >&2; exit 2; }
      renames="$renames $2"
      shift 2
      ;;
    -*) echo "$usage" >&2; exit 2 ;;
    *) [ -f "$1" ] || { echo "not a file (${#1} chars)" >&2; exit 1; }; files+=("$1"); shift ;;
  esac
done
[ ${#files[@]} -gt 0 ] || { echo "$usage" >&2; exit 2; }

# Server names: every NAME= in .env.example, including the optional tuning names listed in its comments.
allowed="$(grep -oE '\b[A-Z][A-Z0-9_]{2,}=' "$repo/.env.example" | tr -d '=' | sort -u |
  grep -vxE 'SERVER_URL|NEXT_PUBLIC_[A-Z0-9_]*|HOST|PORT' | tr '\n' ' ')"
settings="$(sed -n 's/^\([A-Z][A-Z0-9_]*\)=..*/\1/p' "$repo/deploy/server-settings.env" | tr '\n' ' ')"

# mode=keep: the merged NAME=value lines to send. mode=report: "skipped <name>" and "missing <name>" lines (no values).
merge() {
  awk -v q="'" -v allowed="$allowed" -v renames="$renames" -v settings="$settings" -v needed="$needed" -v mode="$1" '
    BEGIN {
      n = split(allowed, a, " "); for (i = 1; i <= n; i++) ok[a[i]] = 1
      n = split(settings, st, " "); for (i = 1; i <= n; i++) set[st[i]] = 1
      n = split(renames, r, " ")
      for (i = 1; i <= n; i++) { eq = index(r[i], "="); to[substr(r[i], 1, eq - 1)] = substr(r[i], eq + 1) }
    }
    function put(name, value) { if (!(name in val)) order[++count] = name; val[name] = value }
    function bare(v) { gsub(/^[ \t]+|[ \t]+$/, "", v); if (v ~ /^".*"$/ || (substr(v, 1, 1) == q && substr(v, length(v)) == q)) v = substr(v, 2, length(v) - 2); return v }
    {
      line = $0; sub(/^[ \t]*export[ \t]+/, "", line)
      if (!match(line, /^[A-Za-z_][A-Za-z0-9_]*=/)) next
      name = substr(line, 1, RLENGTH - 1); raw = substr(line, RLENGTH + 1)
      if (bare(raw) == "") next
      if (name in to) {
        seen[name] = 1
        v = bare(raw); if (v ~ /^[0-9a-fA-F]+$/ && length(v) == 64) v = "0x" v
        m = split(to[name], t, ","); for (j = 1; j <= m; j++) put(t[j], v)
      } else if (name in ok) put(name, raw)
      else skipped[name] = 1
    }
    END {
      if (mode == "keep") {
        for (i = 1; i <= count; i++) if ((order[i] in ok) && !(order[i] in set)) print order[i] "=" val[order[i]]
        exit
      }
      for (s in skipped) print "skipped " s
      for (s in to) if (!(s in seen)) print "unused " s
      for (i = 1; i <= count; i++) if (order[i] in set) print "repo " order[i]
      n = split(needed, nd, " "); for (i = 1; i <= n; i++) if (!(nd[i] in val) && !(nd[i] in set)) print "missing " nd[i]
    }' "${files[@]}"
}

report="$(merge report)"
unused="$(echo "$report" | sed -n 's/^unused //p' | tr '\n' ' ')"
[ -z "$unused" ] || { echo "--as names not set in any file (typo?): $unused; nothing sent" >&2; exit 1; }
# Never replace the VM's file with an empty one (wrong files, all values empty).
[ "$(merge keep | wc -l)" -gt 0 ] || { echo "no server names with a value in the files; nothing sent" >&2; exit 1; }

merge keep | ssh "$host" "set -e; umask 077; mkdir -p ~/$dir
  cat > ~/$dir/server.env.new
  chmod 600 ~/$dir/server.env.new
  mv ~/$dir/server.env.new ~/$dir/server.env"
echo "sent $(merge keep | wc -l | tr -d ' ') names to $host:~/$dir/server.env"
skipped="$(echo "$report" | sed -n 's/^skipped //p' | sort | tr '\n' ' ')"
missing="$(echo "$report" | sed -n 's/^missing //p' | tr '\n' ' ')"
repo_set="$(echo "$report" | sed -n 's/^repo //p' | tr '\n' ' ')"
[ -z "$skipped" ] || echo "left out (not server names in .env.example): $skipped"
[ -z "$repo_set" ] || echo "left out (deploy/server-settings.env sets them for the VM): $repo_set"
[ -z "$missing" ] || echo "MISSING (the live app needs these): $missing"

if ssh "$host" "[ -f ~/$dir/src/deploy/compose.yaml ]"; then
  # `up` recreates the server container because its environment changed; web and Caddy stay as they are.
  ssh "$host" "cd ~/$dir/src && docker compose -f deploy/compose.yaml up -d server"
else
  echo "not deployed yet; run scripts/deploy-vm.sh"
fi
