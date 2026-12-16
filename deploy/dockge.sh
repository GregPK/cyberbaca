#!/usr/bin/env bash
set -euo pipefail

root=$(git -c core.fsmonitor=false rev-parse --show-toplevel)
commit=$(git -C "$root" -c core.fsmonitor=false rev-parse --verify HEAD)
git -C "$root" cat-file -e "$commit:compose.yaml"

remote_command=$(cat <<'REMOTE'
set -eu
umask 077
target=/opt/stacks/cyberbaca
if [ -e "$target" ] || [ -L "$target" ]; then
  echo "Stack path already exists: $target" >&2
  exit 1
fi
docker compose version
df -h /opt/stacks
containers=$(docker ps -aq --filter label=com.docker.compose.project=cyberbaca)
volumes=$(docker volume ls -q)
if [ -n "$containers" ] || printf '%s\n' "$volumes" | grep -Fxq cyberbaca_state; then
  echo 'A Cyberbaca container or state volume already exists' >&2
  exit 1
fi
stage=$(mktemp -d /opt/stacks/.cyberbaca-deploy.XXXXXX)
trap 'if [ -d "$stage" ]; then rm -rf -- "$stage"; fi' EXIT
tar -xf - -C "$stage"
cd "$stage"
{
  printf 'SRE_BROKER_TOKEN=%s\n' "$(openssl rand -hex 24)"
  printf 'SRE_EVAL_TOKEN=%s\n' "$(openssl rand -hex 24)"
  printf 'SRE_DASHBOARD_BIND=192.168.1.16\n'
  printf 'COMPOSE_PROFILES=monitoring\n'
} > .env
docker compose -p cyberbaca config --quiet
mv -T --no-clobber "$stage" "$target"
if [ -d "$stage" ]; then
  echo "Stack path appeared during deployment: $target" >&2
  exit 1
fi
cd "$target"
./deploy/install-container-collector.sh
docker compose -p cyberbaca up --build -d --wait --wait-timeout 90
docker compose -p cyberbaca exec -T worker node src/cli.ts snapshot >/dev/null
docker compose -p cyberbaca ps
REMOTE
)

printf 'Deploying commit %s to docker.dom:/opt/stacks/cyberbaca\n' "$commit"
git -C "$root" archive "$commit" -- compose.yaml package.json package-lock.json src fixtures dashboard deploy config HOMELAB_SRE_SPEC.html |
  ssh -T -o BatchMode=yes docker.dom "$remote_command"
