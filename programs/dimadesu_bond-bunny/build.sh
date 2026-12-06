#!/usr/bin/env bash
# Bond Bunny's native SRTLA library (srtla-lib) as a Linux program. The C sender and the JNI
# wrapper are the app's own, with the flags of its CMakeLists.txt; host/ stands in for
# Android and for the Java class that hands the wrapper one socket per network.
source /recipes/common.sh
recipe=/recipes/dimadesu_bond-bunny
cpp=srtla-lib/src/main/cpp

# The sender is a submodule with an SSH address, so fetch the commit the app names.
srtla=b81ceb604e5d848aa1e6cf2157114f4cf9708b9b
test "$(git ls-tree HEAD -- srtla)" = "160000 commit $srtla	srtla"
fetch_commit https://github.com/dimadesu/srtla "$srtla" /work/srtla

flags=(-O2 -g0 -Wall -Wno-unused-variable -Wno-unused-function -DANDROID=1 '-DVERSION="android-fork"'
    -I "$recipe/host" -I /work/srtla)
# srtla_send.c keeps its command-line main(); the app starts it through srtla_start_android().
gcc "${flags[@]}" -Dmain=srtla_send_main -c -o /work/srtla_send.o /work/srtla/srtla_send.c
gcc "${flags[@]}" -c -o /work/common.o /work/srtla/common.c
g++ "${flags[@]}" -std=c++17 -pthread -o /work/bond-bunny-srtla \
    "$cpp/srtla_android_jni.cpp" "$recipe/host/main.cpp" /work/srtla_send.o /work/common.o
install_binary /work/bond-bunny-srtla bin/bond-bunny-srtla
