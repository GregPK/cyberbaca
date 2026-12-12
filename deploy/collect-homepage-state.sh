#!/bin/sh
set -eu

directory=/opt/stacks/cyberbaca/.homepage-telemetry
temp=$(mktemp "$directory/.state.XXXXXX")
trap 'rm -f -- "$temp"' EXIT
chmod 0644 "$temp"

# Only query this named container and emit these explicitly selected fields.
fields='{"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"state":{{json .State.Status}},"started_at":{{json .State.StartedAt}},"finished_at":{{json .State.FinishedAt}}}'
if ! docker --host unix:///var/run/docker.sock container inspect homepage --format "$fields" |
  jq -e --arg observed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
    select(.project == "homepage" and .service == "homepage") |
    {state, started_at, finished_at, observed_at: $observed}
  ' > "$temp"; then
  printf '%s\n' 'Homepage state unavailable or container identity changed' >&2
  exit 1
fi

mv "$temp" "$directory/state.json"
