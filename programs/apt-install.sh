#!/usr/bin/env bash
set -euo pipefail

export LC_ALL=C DEBIAN_FRONTEND=noninteractive
apt_options=(-o Acquire::Retries=8 -o Acquire::https::Timeout=30)
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT

run_apt() {
  local delay status
  for delay in 30 60 120; do
    if apt-get "${apt_options[@]}" "$@" 2>&1 | tee "$log"; then
      return 0
    else
      status=$?
    fi

    if ! grep -Eq 'Failed to fetch https://snapshot\.ubuntu\.com/ubuntu/[^[:space:]]+[[:space:]]+5[0-9][0-9]([[:space:]]|$)' "$log"; then
      return "$status"
    fi

    # Retry only the failed APT command in the current build layer.
    printf 'Ubuntu snapshot returned HTTP 5xx. Retrying APT in %s seconds.\n' "$delay" >&2
    sleep "$delay"
  done
  apt-get "${apt_options[@]}" "$@"
}

run_apt -o APT::Update::Error-Mode=any update
run_apt install -y --no-install-recommends "$@"
