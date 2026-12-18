import AppKit
import CoreGraphics
import Foundation

let bundle = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath().path
let deadline = ProcessInfo.processInfo.systemUptime + 25
var observed: pid_t?
var firstSeen = 0.0
while ProcessInfo.processInfo.systemUptime < deadline {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    guard let app = NSWorkspace.shared.runningApplications.first(where: {
        $0.bundleURL?.resolvingSymlinksInPath().path == bundle
    }) else {
        if observed != nil { break }
        continue
    }
    if observed == nil {
        observed = app.processIdentifier
        firstSeen = ProcessInfo.processInfo.systemUptime
    }
    guard observed == app.processIdentifier, !app.isTerminated,
          ProcessInfo.processInfo.systemUptime - firstSeen < 12.0 else { break }
    let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
    let visible = list.contains { window in
        guard let pid = window[kCGWindowOwnerPID as String] as? NSNumber,
              let layer = window[kCGWindowLayer as String] as? NSNumber,
              let bounds = window[kCGWindowBounds as String] as? [String: NSNumber] else { return false }
        return pid.int32Value == app.processIdentifier && layer.intValue == 0
            && (bounds["Width"]?.doubleValue ?? 0) > 400
            && (bounds["Height"]?.doubleValue ?? 0) > 300
    }
    if visible && !app.isTerminated {
        print("First main window visible. Requesting one LaunchServices activation.")
        let request = Process()
        request.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        request.arguments = ["-a", bundle]
        try request.run()
        request.waitUntilExit()
        exit(request.terminationStatus)
    }
}
print("No initial main window found for activation.")
