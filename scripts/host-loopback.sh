#!/usr/bin/env bash
# macOS answers only 127.0.0.1 on its loopback interface. This adds the other loopback
# addresses the suite binds: the two links, the eight extra paths, the seventeen source
# hosts and the burst address. Windows and Linux route all of 127.0.0.0/8 already.
set -euo pipefail

if [[ $(uname -s) != Darwin ]]; then
  echo 'Only macOS needs loopback aliases' >&2
  exit 0
fi
for last in 2 3 4 5 6 7 8 9 10 11 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 40; do
  sudo -n ifconfig lo0 alias "127.0.0.$last" up
done
