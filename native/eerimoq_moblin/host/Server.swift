// Starts Moblin's SRTLA server the way the app does, with the suite's ports.
// Usage: moblin-srtla-server <SRTLA port> <SRT endpoint port>

import AVFoundation
import Foundation

final class Delegate: SrtlaServerDelegate {
    func srtlaServerOnClientStart(cameraId _: UUID, name _: String) {}
    func srtlaServerOnClientStop(cameraId _: UUID, name _: String) {}
    func srtlaServerOnVideoBuffer(cameraId _: UUID, sampleBuffer _: CMSampleBuffer) {}
    func srtlaServerOnAudioBuffer(cameraId _: UUID, sampleBuffer _: CMSampleBuffer) {}
}

@main
enum Main {
    static func main() {
        let arguments = CommandLine.arguments
        guard arguments.count == 3, let srtlaPort = UInt16(arguments[1]), let endpointPort = UInt16(arguments[2])
        else {
            FileHandle.standardError.write(Data("Usage: moblin-srtla-server <SRTLA port> <SRT endpoint port>\n".utf8))
            exit(2)
        }
        logToStandardError()
        let settings = SettingsSrtlaServer()
        settings.srtlaPort = srtlaPort
        settings.endpointPort = endpointPort
        let server = SrtlaServer(
            settings: settings,
            delegate: Delegate(),
            timecodesEnabled: false,
            softwareDecoding: false,
            colorRange: .limited
        )
        server.start()
        withExtendedLifetime(server) {
            dispatchMain()
        }
    }
}
