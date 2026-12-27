// What the SRTLA server expects from the rest of the Moblin app: the settings it reads and
// the SRT server it would start next to itself.

import Foundation

enum SettingsStreamColorRange {
    case full
    case limited
}

// A stream of the app can have an SRT port of its own. The suite sets up no streams.
final class SettingsSrtlaServerStream {
    var streamId: String = ""
    var srtPort: UInt16?
}

// In the app the SRT server for SRTLA listens on the SRTLA port plus one. Here that port is
// the suite's SRT endpoint.
final class SettingsSrtlaServer {
    var srtPort: UInt16 = 0
    var srtlaPort: UInt16 = 0
    var endpointPort: UInt16 = 0
    var streams: [SettingsSrtlaServerStream] = []

    func clone() -> SettingsSrtlaServer {
        let new = SettingsSrtlaServer()
        new.srtPort = srtPort
        new.srtlaPort = srtlaPort
        new.endpointPort = endpointPort
        new.streams = streams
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
        srtlaPatches _: Bool,
        streamId _: String? = nil
    ) {}

    func start() {}

    func stop() {}
}
