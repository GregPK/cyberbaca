#!/usr/bin/env bash
set -euo pipefail

stack=${SRE_COLLECTOR_STACK:-/opt/stacks/cyberbaca}
directory=$stack/.monitor-telemetry
entries=$(jq -r '
  def docker_name: type == "string" and test("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$");
  if (.services | type) != "array" then error("Missing services array") else .services end
  | map(select(.container != null) |
    if (.id | type == "string" and test("^[a-z][a-z0-9-]{0,62}$")) and
      (.container.name | docker_name) and (.container.project | docker_name) and (.container.service | docker_name)
    then [.id, .container.name, .container.project, .container.service,
      (.diagnostics.containerLogs == true), (.diagnostics.containerMetrics | type == "object")] | @tsv
    else error("Invalid container selector") end)
  | .[]' "$stack/config/monitors.json")
if [ -z "$entries" ]; then exit 0; fi

fields='{"id":{{json .Id}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"state":{{json .State.Status}},"started_at":{{json .State.StartedAt}},"finished_at":{{json .State.FinishedAt}}}'
docker_read() {
  timeout --kill-after=1s 3s docker --host unix:///var/run/docker.sock "$@"
}
tab=$(printf '\t')
while IFS="$tab" read -r id name project service collect_logs collect_metrics; do
  temp=$(mktemp "$directory/.state.XXXXXX")
  diagnostic_temp=$(mktemp "$directory/.diagnostics.XXXXXX")
  trap 'rm -f -- "$temp" "$diagnostic_temp"' EXIT
  chmod 0644 "$temp" "$diagnostic_temp"
  observed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if ! inspected=$(docker_read container inspect "$name" --format "$fields" 2>/dev/null) ||
      ! container_id=$(printf '%s' "$inspected" | jq -er --arg project "$project" --arg service "$service" '
        select(.project == $project and .service == $service) | .id | select(test("^[a-f0-9]{64}$"))'); then
    printf '{}\n' > "$temp"
    printf '{}\n' > "$diagnostic_temp"
  else
    printf '%s' "$inspected" | jq --arg observed "$observed" --arg name "$name" '
      {container_name: $name, project, service, state, started_at, finished_at, observed_at: $observed}' > "$temp"
    logs=null
    metrics=null
    if [ "$collect_logs" = true ]; then
      # Keep only counts from a bounded log window, including stderr from the container.
      # A failed or truncated Docker read leaves the observation unavailable.
      if log_text=$(docker_read logs --since 2m --tail 100 "$container_id" 2>&1 | head -c 65537 && printf '\001'); then
        log_text=${log_text%$'\001'}
        if [ "$(printf '%s' "$log_text" | wc -c)" -le 65536 ]; then
          logs=$(printf '%s' "$log_text" | jq -Rs --arg observed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
          split("\n") | map(select(length > 0)) |
          {observed_at: $observed, line_count: length,
           error_lines: (map(select(test("(^|[^[:alnum:]_])(error|fatal|panic|exception)([^[:alnum:]_]|$)";"i"))) | length),
           warning_lines: (map(select(test("(^|[^[:alnum:]_])(warn|warning)([^[:alnum:]_]|$)";"i"))) | length),
           signatures: {
             connection_refused: (map(select(test("connection refused|ECONNREFUSED";"i"))) | length),
             timeout: (map(select(test("timed out|timeout|ETIMEDOUT";"i"))) | length),
             dns: (map(select(test("ENOTFOUND|EAI_AGAIN|name resolution|no such host";"i"))) | length),
             out_of_memory: (map(select(test("out of memory|oomkill|oom killed";"i"))) | length),
             authentication: (map(select(test("authentication failed|permission denied|access denied|unauthorized";"i"))) | length)
           }}')
        fi
      fi
    fi
    if [ "$collect_metrics" = true ]; then
      if ! metrics=$(docker_read stats --no-stream --format '{{json .}}' "$container_id" 2>/dev/null |
        jq -ce --arg observed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
          {observed_at: $observed, cpu_percent: (.CPUPerc | sub("%$"; "") | tonumber),
           memory_percent: (.MemPerc | sub("%$"; "") | tonumber)}' 2>/dev/null); then
        metrics=null
      fi
    fi
    jq -n --arg name "$name" --arg project "$project" --arg service "$service" \
      --argjson logs "$logs" --argjson metrics "$metrics" \
      '{container_name:$name,project:$project,service:$service,logs:$logs,metrics:$metrics}' > "$diagnostic_temp"
  fi
  mv "$temp" "$directory/$id.json"
  mv "$diagnostic_temp" "$directory/$id.diagnostics.json"
done <<< "$entries"
