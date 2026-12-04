#!/usr/bin/env bash
source /recipes/common.sh
# Override upstream's moving 1.9.2 branch with the exact source tree.
fetch_commit https://github.com/irlserver/spdlog.git 4a5fdcb0b16f54139f3cd77d59660298e63ed58c /work/spdlog
build_receiver -DFETCHCONTENT_SOURCE_DIR_SPDLOG=/work/spdlog
