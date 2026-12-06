// Temporary: reports what the Network framework offers on a macOS runner, to decide how the
// Moblin sender can reach the suite's loopback links. Not part of the recipe.

import Foundation
import Network

let queue = DispatchQueue(label: "probe")
let port = NWEndpoint.Port(rawValue: 47999)!
var kept: [NWConnection] = []
var started = false

func say(_ message: String) {
    FileHandle.standardOutput.write(Data((message + "\n").utf8))
}

let listenerParameters = NWParameters(dtls: nil, udp: NWProtocolUDP.Options())
listenerParameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.any), port: port)
listenerParameters.allowLocalEndpointReuse = true
let listener = try! NWListener(using: listenerParameters)
listener.stateUpdateHandler = { state in say("listener: state \(state)") }
listener.newConnectionHandler = { connection in
    say("listener: new flow from \(connection.endpoint)")
    connection.start(queue: queue)
    connection.receiveMessage { data, _, _, error in
        let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? "-"
        say("listener: got '\(text)' from \(connection.endpoint), error \(String(describing: error))")
        connection.send(content: data, completion: .idempotent)
    }
}
listener.start(queue: queue)

func attempt(label: String, interface: NWInterface?, local: String?) {
    let parameters = NWParameters(dtls: nil)
    parameters.prohibitExpensivePaths = false
    parameters.requiredInterface = interface
    if let local {
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(local), port: .any)
    }
    let connection = NWConnection(host: "127.0.0.1", port: port, using: parameters)
    connection.stateUpdateHandler = { state in
        let path = connection.currentPath
        say("\(label): state \(state), path \(String(describing: path?.status)), "
            + "local \(String(describing: path?.localEndpoint))")
        if case .ready = state {
            connection.send(content: Data(label.utf8), completion: .contentProcessed { error in
                say("\(label): sent, error \(String(describing: error))")
            })
        }
    }
    connection.receiveMessage { data, _, _, error in
        say("\(label): reply of \(data?.count ?? -1) bytes, error \(String(describing: error))")
    }
    connection.start(queue: queue)
    kept.append(connection)
}

let monitor = NWPathMonitor()
monitor.pathUpdateHandler = { path in
    let interfaces = path.availableInterfaces.map { "\($0.name)/\($0.type)" }
    say("path: \(path.status), interfaces \(interfaces)")
    guard !started else {
        return
    }
    started = true
    attempt(label: "any", interface: nil, local: nil)
    attempt(label: "from-127.0.0.2", interface: nil, local: "127.0.0.2")
    for interface in path.availableInterfaces {
        attempt(label: "via-\(interface.name)", interface: interface, local: nil)
    }
}
monitor.start(queue: queue)
queue.asyncAfter(deadline: .now() + 6) {
    exit(0)
}
dispatchMain()
