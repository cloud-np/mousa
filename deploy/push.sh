#!/usr/bin/env bash
# Deploy mousa to the homeserver from this checkout (run on the laptop, not the server).
#
#   deploy/push.sh            # ship the committed HEAD
#   deploy/push.sh <ref>      # ship another commit, tag or branch
#   MOUSA_DEPLOY_NO_BUILD=1 deploy/push.sh   # ship the code only, don't rebuild/restart
#
# The server cannot clone the private repository, so this streams `git archive <ref>` over
# ssh into MOUSA_DEPLOY_DIR (default ~/mousa on cloudserver), replaces the tracked files
# there (files deleted from the repo are deleted there too) while leaving the server's own
# deploy/.env, deploy/secrets/ and deploy/data/ alone, then runs
# `docker compose -f deploy/compose.yaml up -d --build` and waits for the health check.
#
# Only committed content is shipped: uncommitted edits in this working tree are not.
# The server needs, before the first run (see README.md, "Deploying on the homeserver"):
# deploy/secrets/node_auth_token (the GitHub Packages read token), deploy/.env (accounts),
# and the downloads folder /mnt/storage/non-critical/media/mousa owned by 1000:1000.
set -euo pipefail

REF=${1:-HEAD}
HOST=${MOUSA_DEPLOY_HOST:-cloud-np@100.81.215.90}   # the Tailscale IP: the bare name may resolve to a LAN IPv6
DIR=${MOUSA_DEPLOY_DIR:-/home/cloud-np/mousa}
KEY=${MOUSA_DEPLOY_SSH_KEY:-$HOME/.ssh/cloudserver}
NO_BUILD=${MOUSA_DEPLOY_NO_BUILD:-0}

ssh_opts=(-o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15)
[ -f "$KEY" ] && ssh_opts+=(-i "$KEY")

cd "$(git rev-parse --show-toplevel)"
commit=$(git rev-parse --verify --quiet "$REF^{commit}") || { echo "push.sh: unknown ref '$REF'" >&2; exit 1; }
if [ "$REF" = HEAD ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "push.sh: note: uncommitted changes are NOT deployed; shipping $(git rev-parse --short "$commit")" >&2
fi
echo "push.sh: deploying $(git log -1 --format='%h %s' "$commit") to $HOST:$DIR"

# The remote side reads the tar from stdin; the script itself travels as the ssh command.
remote=$(cat <<'REMOTE'
set -euo pipefail
dir=$DEPLOY_DIR
case "$dir" in /*) ;; *) echo "deploy dir must be absolute" >&2; exit 1 ;; esac
mkdir -p "$dir"
stage=$(mktemp -d "${dir%/}/.incoming.XXXXXX")
trap 'rm -rf "$stage"' EXIT
tar -x -C "$stage"                      # the whole archive arrives before anything is replaced
printf '%s\n' "$DEPLOY_COMMIT" > "$stage/.deployed-commit"
# tracked files only; the server's own state (and the staging dir) is excluded, so --delete
# never touches it
rsync -a --delete \
  --exclude=/deploy/.env --exclude=/deploy/secrets/ --exclude=/deploy/data/ --exclude='/.incoming.*' \
  "$stage/" "$dir/"
cd "$dir"
mkdir -p deploy/data
[ -f deploy/.env ] && chmod 600 deploy/.env
if [ "$DEPLOY_NO_BUILD" = 1 ]; then echo "code updated; not rebuilding (MOUSA_DEPLOY_NO_BUILD=1)"; exit 0; fi
if [ ! -s deploy/secrets/node_auth_token ]; then
  echo "missing deploy/secrets/node_auth_token (GitHub Packages read token); see README.md" >&2
  exit 1
fi
docker compose -f deploy/compose.yaml up -d --build
echo "waiting for the health check…"
for _ in $(seq 1 60); do
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' mousa 2>/dev/null || echo missing)
  case "$status" in
    healthy) echo "mousa is healthy ($(cat .deployed-commit | cut -c1-12))"; exit 0 ;;
    unhealthy|exited|dead|missing) break ;;
  esac
  sleep 3
done
echo "mousa did not become healthy (status: $status); last log lines:" >&2
docker logs --tail 40 mousa >&2 || true
exit 1
REMOTE
)

git archive --format=tar "$commit" |
  ssh "${ssh_opts[@]}" "$HOST" \
    "DEPLOY_DIR=$(printf %q "$DIR") DEPLOY_COMMIT=$commit DEPLOY_NO_BUILD=$(printf %q "$NO_BUILD") bash -c $(printf %q "$remote")"
