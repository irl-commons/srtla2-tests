#!/usr/bin/env bash
# Sourced by the container build entry points.
set -euo pipefail

fetch_commit() {
    local url=$1 commit=$2 destination=$3
    git init --quiet "$destination"
    git -C "$destination" -c fetch.fsckObjects=true fetch --quiet --depth=1 --no-tags "$url" "$commit"
    git -C "$destination" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$destination" rev-parse HEAD)" = "$commit"
}

install_binary() {
    install -D -m 755 "$1" "/out/$2"
    strip "/out/$2"
}

build_receiver() {
    cmake -S . -B /work/cmake -DCMAKE_BUILD_TYPE=Release -DSRTLA_BUILD_TESTS=OFF "$@"
    cmake --build /work/cmake --parallel "$JOBS" --target srtla_rec
    install_binary /work/cmake/srtla_rec bin/srtla_rec
}

use_rust() {
    rustup-init -y --no-modify-path --default-toolchain none
    rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal
    rustc "+$RUST_TOOLCHAIN" --version --verbose
}

build_rust() {
    cargo "+$RUST_TOOLCHAIN" build --locked --release --jobs "$JOBS" "$@"
}

build_go() {
    mkdir -p /out/bin
    go build -mod=readonly -modcacherw -trimpath -buildvcs=false -p "$JOBS" -ldflags '-s -w' -o "/out/bin/$1" "$2"
}
