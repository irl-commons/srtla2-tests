// Stands in for Moblink relays. In the app a relay is another device: the streamer asks it
// for a tunnel, the relay answers with a UDP port, and it forwards every datagram between
// that port and the destination over its own network. The SRTLA client treats the port as
// one more link.
//
// Here each relay sends from one of the suite's link addresses, so the suite sees one source
// address per link. Nothing in a datagram is changed.

import Foundation

let relayQueue = DispatchQueue(label: "relays")

// One tunnel: the port the streamer sends to and the socket towards the destination.
final class Tunnel: @unchecked Sendable {
    let port: UInt16
    private var streamer: sockaddr_in?
    private var sources: [any DispatchSourceRead] = []

    init(address: String, destination: sockaddr_in) throws {
        let inner = try udpSocket(host: "127.0.0.1", port: 0)
        let outer: Int32
        do {
            outer = try udpSocket(host: address, port: 0)
        } catch {
            close(inner)
            throw error
        }
        do {
            try connectSocket(outer, to: destination)
        } catch {
            close(inner)
            close(outer)
            throw error
        }
        port = boundPort(inner)
        sources = [
            onDatagram(inner, queue: relayQueue) { [weak self] packet, from in
                self?.streamer = from
                sendDatagram(outer, packet)
            },
            onDatagram(outer, queue: relayQueue) { [weak self] packet, _ in
                if let streamer = self?.streamer {
                    sendDatagram(inner, packet, to: streamer)
                }
            },
        ]
    }

    func stop() {
        for source in sources {
            source.cancel()
        }
    }
}

final class Relay {
    let id = UUID()
    let name: String
    let address: String
    var tunnel: Tunnel?

    init(name: String, address: String) {
        self.name = name
        self.address = address
    }
}
