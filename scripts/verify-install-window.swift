import CoreGraphics
import Foundation

// Only inspect on-screen window metadata. Never capture pixels or request accessibility.
guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]), pid > 0 else {
    exit(2)
}
var ready = 0
for _ in 0..<60 {
    Thread.sleep(forTimeInterval: 0.5)
    let windows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
    ) as? [[String: Any]]
    let window = windows?.first {
        $0[kCGWindowOwnerPID as String] as? Int == pid &&
        $0[kCGWindowLayer as String] as? Int == 0 &&
        ($0[kCGWindowAlpha as String] as? Double ?? 0) > 0
    }
    if let bounds = window?[kCGWindowBounds as String] as? [String: Any],
       let width = bounds["Width"] as? Double, let height = bounds["Height"] as? Double,
       width >= 100, height >= 100 {
        ready += 1
        if ready >= 3 {
            print(#"{"pid":\#(pid),"samples":\#(ready),"width":\#(Int(width)),"height":\#(Int(height))}"#)
            exit(0)
        }
    } else {
        ready = 0
    }
}
FileHandle.standardError.write(Data("No on-screen LifeDesk window within 30 seconds\n".utf8))
exit(1)
