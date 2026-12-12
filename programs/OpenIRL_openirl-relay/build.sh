#!/usr/bin/env bash
source /recipes/common.sh
# The relay's CMake file downloads these by release tag. Fetch the same tags by commit instead.
fetch_commit https://github.com/gabime/spdlog.git 79524ddd08a4ec981b7fea76afd08ee05f83755d /work/spdlog
fetch_commit https://github.com/nlohmann/json.git 9cca280a4d0ccf0c08f47a99aa71d1b0e52f8d03 /work/json
fetch_commit https://github.com/marzer/tomlplusplus.git 30172438cee64926dc41fdd9c11fb3ba5b2ba9de /work/tomlplusplus
fetch_commit https://github.com/yhirose/cpp-httplib.git a7bc00e3307fecdb4d67545e93be7b88cfb1e186 /work/httplib
# The SRTLA receiver is part of the SRT fork in the srt submodule.
cmake -S srt -B /work/srt-build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/work/srt \
    -DENABLE_APPS=OFF -DENABLE_UNITTESTS=OFF -DENABLE_SHARED=OFF
cmake --build /work/srt-build --parallel "$JOBS" --target install
PKG_CONFIG_PATH=/work/srt/lib/pkgconfig:/work/srt/lib64/pkgconfig cmake -S . -B /work/cmake \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/work/srt -DRELAY_BUILD_TESTS=OFF \
    -DFETCHCONTENT_FULLY_DISCONNECTED=ON \
    -DFETCHCONTENT_SOURCE_DIR_SPDLOG=/work/spdlog \
    -DFETCHCONTENT_SOURCE_DIR_NLOHMANN_JSON=/work/json \
    -DFETCHCONTENT_SOURCE_DIR_TOMLPLUSPLUS=/work/tomlplusplus \
    -DFETCHCONTENT_SOURCE_DIR_HTTPLIB=/work/httplib
cmake --build /work/cmake --parallel "$JOBS" --target relay
install_binary /work/cmake/relay bin/relay
install -D -m 755 /recipes/OpenIRL_openirl-relay/start-relay.mjs /out/bin/start-relay
