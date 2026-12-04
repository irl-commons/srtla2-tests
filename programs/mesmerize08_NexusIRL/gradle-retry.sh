#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
if ./gradlew "$@" 2>&1 | tee "$log"; then
    exit 0
else
    status=("${PIPESTATUS[@]}")
fi
if (( status[1] != 0 )); then
    exit "${status[1]}"
fi

if ! grep -Eq "^- Plugin Repositories \(could not resolve plugin artifact |^[[:space:]>]*Could not (GET|HEAD) 'https?://" "$log"; then
    exit "${status[0]}"
fi

echo 'Gradle dependency fetch failed. Retrying once in 10 seconds.' >&2
sleep 10
./gradlew --refresh-dependencies "$@"
