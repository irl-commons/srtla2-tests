#!/usr/bin/env bash
# Sourced by the native build recipes, which run on the runner itself with its own bash:
# Git Bash on Windows and bash 3.2 on macOS.
set -euo pipefail

source "$RECIPES/../programs/common.sh"

install_binary() {
    mkdir -p "$(dirname "$OUT/$2")"
    cp "$1" "$OUT/$2"
    chmod 755 "$OUT/$2"
}
