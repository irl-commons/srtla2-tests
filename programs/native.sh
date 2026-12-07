#!/usr/bin/env bash
# Sourced by the build recipes that name a Windows or macOS runner. They run on the runner
# itself with its own bash: Git Bash on Windows and bash 3.2 on macOS.
set -euo pipefail

source "$RECIPES/common.sh"

install_binary() {
    mkdir -p "$(dirname "$OUT/$2")"
    cp "$1" "$OUT/$2"
    chmod 755 "$OUT/$2"
}
