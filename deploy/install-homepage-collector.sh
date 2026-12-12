#!/bin/sh
set -eu

stack=/opt/stacks/cyberbaca
install -d -m 0755 "$stack/.homepage-telemetry"
for unit in cyberbaca-homepage-state.service cyberbaca-homepage-state.timer; do
  target=/etc/systemd/system/$unit
  if [ -e "$target" ] && ! cmp -s "$stack/deploy/$unit" "$target"; then
    echo "Existing systemd unit differs: $target" >&2
    exit 1
  fi
done
install -m 0644 "$stack/deploy/cyberbaca-homepage-state.service" "$stack/deploy/cyberbaca-homepage-state.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl start cyberbaca-homepage-state.service
systemctl enable --now cyberbaca-homepage-state.timer
