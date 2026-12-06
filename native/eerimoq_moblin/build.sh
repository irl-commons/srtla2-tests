#!/usr/bin/env bash
source "$RECIPES/common.sh"
host="$RECIPE/host"
generated="$WORK/generated"
mkdir -p "$generated"
swiftc --version

# The helpers of the app-wide files that the SRTLA code calls, as they are at the pinned commit.
take() {
    local output=$1
    shift
    node "$RECIPE/extract.ts" "$@" > "$generated/$output"
}
utils=Common/Various/CommonUtils.swift
take DataAccessors.swift "$utils" 'extension Data' \
    getInt64Be getUInt32Be getUInt16Be getFourBytesBe setUInt16Be setUInt32Be setInt64Be
take DataRandom.swift Moblin/Various/Utils/Utils.swift 'extension Data' random
take Duration.swift "$utils" 'extension Duration' milliseconds
take Comparable.swift "$utils" 'extension Comparable' clamped
take StringCArray.swift Moblin/Various/Utils/Utils.swift 'extension String' 'init(cArray:'
take PathInterfaces.swift Moblin/Various/Network/NetworkUtils.swift 'extension NWPath' uniqueAvailableInterfaces
take Port.swift Moblin/Various/Network/NetworkUtils.swift 'extension NWEndpoint.Port' 'init(integer:'

compile() {
    local name=$1 module=$2
    shift 2
    swiftc -swift-version 6 -O -parse-as-library -module-name "$module" "$@" \
        Moblin/Media/Srtla/Common/Srt.swift \
        Moblin/Media/Srtla/Common/Srtla.swift \
        Moblin/Various/Logger.swift \
        Moblin/Various/SimpleTimer.swift \
        "$generated/DataAccessors.swift" "$generated/DataRandom.swift" \
        "$host/Log.swift" \
        -o "$WORK/$name"
    install_binary "$WORK/$name" "bin/$name"
}

compile moblin-srtla-server MoblinSrtlaServer -I "$host/libsrt" \
    Moblin/Media/Srtla/Server/SrtlaServer.swift \
    Moblin/Media/Srtla/Server/SrtlaServerClient.swift \
    Moblin/Media/Srtla/Server/SrtlaServerClientConnection.swift \
    Moblin/Media/HaishinKit/Extension/ExpressibleByIntegerLiteral+Extension.swift \
    Moblin/Media/HaishinKit/Util/Atomic.swift \
    Moblin/Media/HaishinKit/Util/BitrateStats.swift \
    Moblin/Media/HaishinKit/Util/ByteWriter.swift \
    "$host/ServerApp.swift" "$host/Server.swift"

compile moblin-srtla-client MoblinSrtlaClient \
    Moblin/Media/Srtla/Client/LocalListener.swift \
    Moblin/Media/Srtla/Client/RemoteConnection.swift \
    Moblin/Media/Srtla/Client/SrtAckDeduplicator.swift \
    Moblin/Media/Srtla/Client/SrtlaClient.swift \
    Moblin/Various/Network/DnsLookup.swift \
    "$generated/Duration.swift" "$generated/Comparable.swift" "$generated/StringCArray.swift" \
    "$generated/PathInterfaces.swift" "$generated/Port.swift" \
    "$host/ClientApp.swift" "$host/Sockets.swift" "$host/Relay.swift" "$host/Client.swift"
