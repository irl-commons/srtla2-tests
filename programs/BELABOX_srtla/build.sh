#!/usr/bin/env bash
source /recipes/common.sh
for binary in srtla_rec srtla_send; do
    gcc -O2 -g0 -Wall "-DVERSION=\"${SOURCE_COMMIT:0:12}\"" -o "$binary" "$binary.c" common.c
    install_binary "$binary" "bin/$binary"
done
