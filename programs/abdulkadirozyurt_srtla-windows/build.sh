#!/usr/bin/env bash
source "$RECIPES/native.sh"
# Temporary, to check that the weekly run lists this program as not run.
exit 1
gcc --version
# The flags of the project's Makefile on Windows. -static keeps the MinGW runtime out of the
# search path of the fresh environment the trials start the program in.
# The linker writes the build time into the file unless told not to.
flags=(-O2 -g0 -Wall "-DVERSION=\"${SOURCE_COMMIT:0:12}\"" -D_WIN32 -static -Wl,--no-insert-timestamp)
gcc "${flags[@]}" -o srtla_send.exe srtla_send.c common.c -lws2_32
# srtla_rec.c calls time() without including time.h. GCC 14 and later refuse the implicit
# declaration, so the header comes from the command line.
gcc "${flags[@]}" -include time.h -o srtla_rec.exe srtla_rec.c common.c -lws2_32
for binary in srtla_rec srtla_send; do
    install_binary "$binary.exe" "bin/$binary.exe"
done
