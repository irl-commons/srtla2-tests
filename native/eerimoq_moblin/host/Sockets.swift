// Plain UDP sockets for the parts that are not Moblin: the SRT side of the client and the
// relay tunnels. A socket here can be bound to one of the suite's loopback addresses.

import Foundation

struct HostError: Error, CustomStringConvertible {
    let description: String

    init(_ description: String) {
        self.description = description
    }
}

private func systemError(_ call: String) -> HostError {
    HostError("\(call): \(String(cString: strerror(errno)))")
}

func ipv4Address(_ host: String, port: UInt16) throws -> sockaddr_in {
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = port.bigEndian
    guard inet_pton(AF_INET, host, &address.sin_addr) == 1 else {
        throw HostError("Not an IPv4 address: \(host)")
    }
    return address
}

private func withSocketAddress<Result>(
    _ address: sockaddr_in,
    _ body: (UnsafePointer<sockaddr>, socklen_t) -> Result
) -> Result {
    var address = address
    return withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            body($0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
}

// A non-blocking UDP socket bound to the address. Port 0 takes a free port.
func udpSocket(host: String, port: UInt16) throws -> Int32 {
    let address = try ipv4Address(host, port: port)
    let descriptor = socket(AF_INET, SOCK_DGRAM, 0)
    guard descriptor >= 0 else {
        throw systemError("socket")
    }
    guard withSocketAddress(address, { bind(descriptor, $0, $1) }) == 0 else {
        let error = systemError("bind \(host):\(port)")
        close(descriptor)
        throw error
    }
    _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
    return descriptor
}

func connectSocket(_ descriptor: Int32, to address: sockaddr_in) throws {
    guard withSocketAddress(address, { connect(descriptor, $0, $1) }) == 0 else {
        throw systemError("connect")
    }
}

func boundPort(_ descriptor: Int32) -> UInt16 {
    var address = sockaddr_in()
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            getsockname(descriptor, $0, &length)
        }
    }
    return UInt16(bigEndian: address.sin_port)
}

func sendDatagram(_ descriptor: Int32, _ packet: Data) {
    packet.withUnsafeBytes { bytes in
        _ = send(descriptor, bytes.baseAddress, bytes.count, 0)
    }
}

func sendDatagram(_ descriptor: Int32, _ packet: Data, to address: sockaddr_in) {
    packet.withUnsafeBytes { bytes in
        _ = withSocketAddress(address) { sendto(descriptor, bytes.baseAddress, bytes.count, 0, $0, $1) }
    }
}

// Calls the handler on the queue for every datagram, until the returned source is cancelled.
// Cancelling closes the socket.
func onDatagram(
    _ descriptor: Int32,
    queue: DispatchQueue,
    handler: @escaping @Sendable (Data, sockaddr_in) -> Void
) -> any DispatchSourceRead {
    let source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
    source.setEventHandler {
        var buffer = [UInt8](repeating: 0, count: 2048)
        while true {
            var from = sockaddr_in()
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let count = buffer.withUnsafeMutableBytes { bytes in
                withUnsafeMutablePointer(to: &from) { pointer in
                    pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        recvfrom(descriptor, bytes.baseAddress, bytes.count, 0, $0, &length)
                    }
                }
            }
            // No more datagrams for now, or an ICMP error on a connected socket.
            guard count >= 0 else {
                return
            }
            handler(Data(buffer[0 ..< count]), from)
        }
    }
    source.setCancelHandler {
        close(descriptor)
    }
    source.activate()
    return source
}
