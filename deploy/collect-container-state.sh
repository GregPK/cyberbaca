#!/bin/sh
set -eu

stack=/opt/stacks/cyberbaca
directory=$stack/.monitor-telemetry
entries=$(jq -r '
  def docker_name: type == "string" and test("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$");
  if (.services | type) != "array" then error("Missing services array") else .services end
  | map(select(.container != null) |
    if (.id | type == "string" and test("^[a-z][a-z0-9-]{0,62}$")) and
      (.container.name | docker_name) and (.container.project | docker_name) and (.container.service | docker_name)
    then [.id, .container.name, .container.project, .container.service] | @tsv
    else error("Invalid container selector") end)
  | .[]' "$stack/config/monitors.json")
if [ -z "$entries" ]; then exit 0; fi

fields='{"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"state":{{json .State.Status}},"started_at":{{json .State.StartedAt}},"finished_at":{{json .State.FinishedAt}}}'
tab=$(printf '\t')
printf '%s\n' "$entries" | while IFS="$tab" read -r id name project service; do
  temp=$(mktemp "$directory/.state.XXXXXX")
  trap 'rm -f -- "$temp"' EXIT
  chmod 0644 "$temp"
  observed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if ! docker --host unix:///var/run/docker.sock container inspect "$name" --format "$fields" 2>/dev/null |
    jq -e --arg observed "$observed" --arg name "$name" --arg project "$project" --arg service "$service" '
      select(.project == $project and .service == $service) |
      {container_name: $name, project, service, state, started_at, finished_at, observed_at: $observed}
    ' > "$temp"; then
    # Invalidate the previous sample without making a claim about a missing container.
    printf '{}\n' > "$temp"
  fi
  mv "$temp" "$directory/$id.json"
done
