// Runs Moblin's SRTLA client the way the app does for a new SRTLA stream, with the suite's
// SRT packets in place of the app's own SRT sender.
// Usage: moblin-srtla-client <SRT port> <SRTLA host> <SRTLA port> <links file>
//
// The client opens its own links on the interfaces the system reports as cellular, Wi-Fi or
// wired Ethernet, and none of those reaches a loopback address. The links of this program
// are relay links: one relay per line of the links file, sending from that address.

import Foundation
import Network

private let hostQueue = DispatchQueue(label: "host")
// Model.startNetStreamSrt passes this to the stream and waits as long before it tries again.
private let reconnectTime = 5.0

final class SrtlaStream: SrtlaDelegate, @unchecked Sendable {
    private let uri: String
    private let relays: [Relay]
    private var endpoints: [UUID: NWEndpoint] = [:]
    private var destination: sockaddr_in?
    private var client: SrtlaClient?
    private let reconnectTimer = SimpleTimer(queue: hostQueue)
    private var srtSocket: Int32 = -1
    private var srtSource: (any DispatchSourceRead)?
    private var srtPeer: sockaddr_in?
    private var ready = false

    init(uri: String, links: [String]) {
        self.uri = uri
        relays = links.enumerated().map { Relay(name: "Relay \($0.offset + 1)", address: $0.element) }
    }

    func open(srtPort: UInt16) throws {
        let descriptor = try udpSocket(host: "0.0.0.0", port: srtPort)
        hostQueue.async {
            self.srtSocket = descriptor
            self.srtSource = onDatagram(descriptor, queue: hostQueue) { [weak self] packet, from in
                self?.handleSrtPacket(packet: packet, from: from)
            }
            self.start()
        }
    }

    // Model.startNetStream and Media.srtStartStream, with the settings of a new stream.
    private func start() {
        stopTunnels()
        client?.stop()
        let client = SrtlaClient(
            delegate: self,
            passThrough: false,
            mpegtsPacketsPerPacket: 7,
            packetPadding: false,
            networkInterfaceNames: [],
            connectionPriorities: SettingsStreamSrtConnectionPriorities(),
            srtImplementation: .moblin,
            srtlaImplementation: .classic
        )
        self.client = client
        client.start(uri: uri, timeout: reconnectTime + 1, dnsLookupStrategy: .system)
    }

    // Model.onDisconnected: stop the stream and start it again after the reconnect time.
    private func handleDisconnected() {
        ready = false
        stopTunnels()
        client?.stop()
        client = nil
        reconnectTimer.startSingleShot(timeout: reconnectTime) { [weak self] in
            self?.start()
        }
    }

    // The app's SRT sender starts when the client is ready and stops with the stream.
    private func handleSrtPacket(packet: Data, from: sockaddr_in) {
        srtPeer = from
        guard ready, let client else {
            return
        }
        srtlaClientQueue.async {
            client.handleLocalPacket(packet: packet)
        }
    }

    // MoblinkStreamer.startTunnels: every relay opens a tunnel to the destination.
    private func startTunnels(address: String, port: UInt16) {
        guard let destination = try? ipv4Address(address, port: port) else {
            logger.info("relay: Not an IPv4 destination: \(address)")
            return
        }
        self.destination = destination
        for relay in relays {
            startTunnel(relay: relay)
        }
    }

    // Relay.startTunnelInternal: the old tunnel is reported as removed before the new one
    // is added under the same relay ID.
    private func startTunnel(relay: Relay) {
        guard let destination else {
            return
        }
        stopTunnel(relay: relay)
        do {
            relay.tunnel = try Tunnel(address: relay.address, destination: destination)
        } catch {
            logger.info("relay: \(relay.name): \(error)")
            return
        }
        guard let tunnel = relay.tunnel, let port = NWEndpoint.Port(rawValue: tunnel.port) else {
            return
        }
        let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)
        endpoints[relay.id] = endpoint
        client?.addMoblink(endpoint: endpoint, id: relay.id, name: relay.name)
    }

    private func stopTunnel(relay: Relay) {
        if let endpoint = endpoints.removeValue(forKey: relay.id) {
            client?.removeMoblink(endpoint: endpoint)
        }
        relay.tunnel?.stop()
        relay.tunnel = nil
    }

    private func stopTunnels() {
        destination = nil
        for relay in relays {
            stopTunnel(relay: relay)
        }
    }

    func srtlaReady(port _: UInt16) {
        hostQueue.async {
            self.ready = true
        }
    }

    func srtlaError(message: String) {
        logger.info("stream: SRT error: \(message)")
        hostQueue.async {
            self.handleDisconnected()
        }
    }

    func srtlaReceivedPacket(packet: Data) {
        hostQueue.async {
            if let peer = self.srtPeer {
                sendDatagram(self.srtSocket, packet, to: peer)
            }
        }
    }

    func moblinkStreamerDestinationAddress(address: String, port: UInt16) {
        hostQueue.async {
            self.startTunnels(address: address, port: port)
        }
    }

    func moblinkStreamerRestartTunnel(relayId: UUID) {
        hostQueue.async {
            if let relay = self.relays.first(where: { $0.id == relayId }) {
                self.startTunnel(relay: relay)
            }
        }
    }
}

@main
enum Main {
    static func main() {
        let arguments = CommandLine.arguments
        guard arguments.count == 5, let srtPort = UInt16(arguments[1]), UInt16(arguments[3]) != nil,
              let links = try? String(contentsOfFile: arguments[4], encoding: .utf8)
        else {
            exitWith("Usage: moblin-srtla-client <SRT port> <SRTLA host> <SRTLA port> <links file>", code: 2)
        }
        logToStandardError()
        let addresses = links.split(whereSeparator: \.isNewline).map(String.init)
        let stream = SrtlaStream(uri: "srtla://\(arguments[2]):\(arguments[3])", links: addresses)
        do {
            try stream.open(srtPort: srtPort)
        } catch {
            exitWith("\(error)", code: 1)
        }
        withExtendedLifetime(stream) {
            dispatchMain()
        }
    }
}
