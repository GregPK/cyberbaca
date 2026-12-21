#!/bin/sh
set -eu

stack=/opt/stacks/cyberbaca
install -d -m 0755 "$stack/.monitor-telemetry"
for unit in cyberbaca-container-state.service cyberbaca-container-state.timer; do
  target=/etc/systemd/system/$unit
  if [ -e "$target" ] && ! cmp -s "$stack/deploy/$unit" "$target"; then
    if [ "$unit" != cyberbaca-container-state.service ] ||
        ! sed 's/^TimeoutStartSec=10s$/TimeoutStartSec=60s/' "$target" | cmp -s - "$stack/deploy/$unit"; then
      echo "Existing systemd unit differs: $target" >&2
      exit 1
    fi
  fi
done
install -m 0644 "$stack/deploy/cyberbaca-container-state.service" "$stack/deploy/cyberbaca-container-state.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl start cyberbaca-container-state.service
systemctl enable --now cyberbaca-container-state.timer
