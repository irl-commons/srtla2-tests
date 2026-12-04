#!/usr/bin/env bash
source /recipes/common.sh
# Use the same spdlog source pin as the other C++ receivers.
fetch_commit https://github.com/irlserver/spdlog.git 4a5fdcb0b16f54139f3cd77d59660298e63ed58c /work/spdlog
cmake -S /work/spdlog -B /work/spdlog-build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/work/prefix
cmake --build /work/spdlog-build --parallel "$JOBS" --target install
build_receiver -DCMAKE_PREFIX_PATH=/work/prefix
