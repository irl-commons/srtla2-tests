#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --inside ]]; then
  shift
  if [[ $(readlink /proc/self/ns/net) == "$CONFORMANCE_PARENT_NET" ]]; then
    echo 'Network namespace is unchanged' >&2
    exit 1
  fi
  if [[ $(awk -F: 'NR > 2 {gsub(/ /, "", $1); print $1}' /proc/net/dev) != lo ]]; then
    echo 'Network namespace must have only loopback' >&2
    exit 1
  fi
  exec "$@"
fi

if [[ $# -eq 0 ]]; then
  echo 'Provide a command to run inside the network namespace' >&2
  exit 2
fi
command_path=$(command -v -- "$1")
shift
set -- "$(realpath -- "$command_path")" "$@"

script=$(realpath -- "$0")
export CONFORMANCE_PARENT_NET
CONFORMANCE_PARENT_NET=$(readlink /proc/self/ns/net)
if [[ ${CONFORMANCE_NETNS_MODE:-user} == sudo ]]; then
  name="srtla-conformance-$$"
  sudo -n ip netns add "$name"
  trap 'sudo -n ip netns del "$name"' EXIT
  sudo -n ip -n "$name" link set lo up
  sudo -n ip -n "$name" -6 addr add ::2/128 dev lo 2>/dev/null || true
  sudo -n ip -n "$name" -6 addr add ::3/128 dev lo 2>/dev/null || true
  sudo -n ip netns exec "$name" unshare --pid --mount-proc --fork --kill-child -- \
    setpriv --reuid "$(id -u)" --regid "$(id -g)" --init-groups \
    env "CONFORMANCE_PARENT_NET=$CONFORMANCE_PARENT_NET" "$script" --inside "$@"
else
  exec unshare --user --map-root-user --net --pid --mount-proc --fork --kill-child -- \
    bash -ec 'ip link set lo up; ip -6 addr add ::2/128 dev lo 2>/dev/null || true; ip -6 addr add ::3/128 dev lo 2>/dev/null || true; export CONFORMANCE_NESTED_PID=1; exec "$@"' bash "$script" --inside "$@"
fi
