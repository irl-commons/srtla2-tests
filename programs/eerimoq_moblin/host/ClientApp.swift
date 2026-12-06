// What the SRTLA client expects from the rest of the Moblin app: the stream settings it is
// created with and a few constants. The values a new stream has in the app are set where the
// client is created, in Client.swift.

import Foundation

enum SettingsStreamSrtImplementation {
    case moblin
    case official
}

enum SettingsStreamSrtlaImplementation {
    case classic
    case experimental
}

enum SettingsDnsLookupStrategy {
    case system
    case ipv4
    case ipv6
    case ipv4AndIpv6
}

final class SettingsNetworkInterfaceName: @unchecked Sendable {
    var interfaceName: String = ""
    var name: String = ""
}

final class SettingsStreamSrtConnectionPriority {
    var name: String
    var priority: Int = 1
    var enabled: Bool = true
    var relayId: UUID?

    init(name: String) {
        self.name = name
    }

    func clone() -> SettingsStreamSrtConnectionPriority {
        let new = SettingsStreamSrtConnectionPriority(name: name)
        new.priority = priority
        new.enabled = enabled
        new.relayId = relayId
        return new
    }
}

final class SettingsStreamSrtConnectionPriorities: @unchecked Sendable {
    var enabled: Bool = false
    var priorities: [SettingsStreamSrtConnectionPriority] = []
}

// Read by the app's statistics view only.
struct BondingConnection {
    let name: String
    var usage: UInt64
    var rtt: Int?
}

// The two constants of the MPEG transport stream that the client pads packets with.
enum MpegTsPacket {
    static let size = 188
    static let syncByte: UInt8 = 0x47
}

// Used for one log line.
var sizeFormatter: ByteCountFormatter {
    let formatter = ByteCountFormatter()
    formatter.allowsNonnumericFormatting = false
    formatter.countStyle = .decimal
    return formatter
}
