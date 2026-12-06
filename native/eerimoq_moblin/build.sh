#!/usr/bin/env bash
source "$RECIPES/common.sh"
host="$RECIPE/host"
generated="$WORK/generated"
mkdir -p "$generated"
swiftc --version

# The byte accessors of the app-wide files, as they are at the pinned commit.
node "$RECIPE/extract.ts" Common/Various/CommonUtils.swift 'extension Data' \
    getUInt32Be getUInt16Be setUInt16Be setUInt32Be > "$generated/DataAccessors.swift"
node "$RECIPE/extract.ts" Moblin/Various/Utils/Utils.swift 'extension Data' \
    random > "$generated/DataRandom.swift"

swiftc -swift-version 6 -O -parse-as-library -module-name MoblinSrtlaServer -I "$host/libsrt" \
    Moblin/Media/Srtla/Common/Srt.swift \
    Moblin/Media/Srtla/Common/Srtla.swift \
    Moblin/Media/Srtla/Server/SrtlaServer.swift \
    Moblin/Media/Srtla/Server/SrtlaServerClient.swift \
    Moblin/Media/Srtla/Server/SrtlaServerClientConnection.swift \
    Moblin/Media/HaishinKit/Extension/ExpressibleByIntegerLiteral+Extension.swift \
    Moblin/Media/HaishinKit/Util/Atomic.swift \
    Moblin/Media/HaishinKit/Util/BitrateStats.swift \
    Moblin/Media/HaishinKit/Util/ByteWriter.swift \
    Moblin/Various/Logger.swift \
    Moblin/Various/SimpleTimer.swift \
    "$generated/DataAccessors.swift" "$generated/DataRandom.swift" \
    "$host/App.swift" "$host/Server.swift" \
    -o "$WORK/moblin-srtla-server"
install_binary "$WORK/moblin-srtla-server" bin/moblin-srtla-server
