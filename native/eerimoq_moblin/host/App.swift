// What the SRTLA code expects from the rest of the Moblin app: the settings it reads and the
// SRT server it would start next to the SRTLA server.

import Foundation

enum SettingsStreamColorRange {
    case full
    case limited
}

// In the app the SRT server for SRTLA listens on the SRTLA port plus one. Here that port is
// the suite's SRT endpoint.
final class SettingsSrtlaServer {
    var srtPort: UInt16 = 0
    var srtlaPort: UInt16 = 0
    var endpointPort: UInt16 = 0

    func clone() -> SettingsSrtlaServer {
        let new = SettingsSrtlaServer()
        new.srtPort = srtPort
        new.srtlaPort = srtlaPort
        new.endpointPort = endpointPort
        return new
    }

    func srtlaSrtPort() -> UInt16 {
        endpointPort
    }
}

// The app's SRT server decodes the stream with libsrt. The suite brings its own SRT endpoint.
final class SrtServer: @unchecked Sendable {
    weak var srtlaServer: SrtlaServer?

    init(
        timecodesEnabled _: Bool,
        softwareDecoding _: Bool,
        colorRange _: SettingsStreamColorRange,
        port _: UInt16,
        srtlaPatches _: Bool
    ) {}

    func start() {}

    func stop() {}
}

func logToStandardError() {
    logger.debugEnabled = true
    logger.handler = { message in
        FileHandle.standardError.write(Data((message + "\n").utf8))
    }
}
