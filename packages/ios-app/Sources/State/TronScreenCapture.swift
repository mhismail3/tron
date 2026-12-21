import CoreMedia
import TronMobileCore
import UIKit

@MainActor
enum TronScreenCapture {
    static let maximumBytes = 600 * 1_024
    private(set) static var privateControls = 0
    static let privacy = Bundle.main.bundleIdentifier == "com.tron.mobile.testhost"
        ? ScreenBroadcastPassStore(accessGroup: "MYGKXH6TY4.com.tron.mobile.testhost") : ScreenBroadcastPassStore.shared

    static func holdPrivate() -> Bool {
        privateControls += 1
        guard privateControls == 1 else { return true }
        do { try privacy.presentPrivate() } catch {
            privateControls -= 1
            return false
        }
        return true
    }

    static func clearStalePrivate() {
        if privateControls == 0 { try? privacy.endPrivate(at: CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))) }
    }

    static func releasePrivate() {
        privateControls -= 1
        if privateControls == 0 { try? privacy.endPrivate(at: CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))) }
    }

    static func capture() -> (mimeType: String, data: Data)? {
        guard privateControls == 0, let window = UIApplication.shared.connectedScenes
            .compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return nil }
        for scale in [2.0, 1.0] {
            let format = UIGraphicsImageRendererFormat()
            format.scale = scale
            let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
                _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
            }
            if let data = image.jpegData(compressionQuality: 0.7), data.count <= maximumBytes {
                flash(window)
                return ("image/jpeg", data)
            }
        }
        return nil
    }

    private static func flash(_ window: UIWindow) {
        let overlay = UIView(frame: window.bounds)
        overlay.backgroundColor = .white
        overlay.alpha = 0.7
        overlay.isUserInteractionEnabled = false
        overlay.accessibilityElementsHidden = true
        window.addSubview(overlay)
        UIView.animate(withDuration: 0.35, delay: 0, options: [.curveEaseOut]) { overlay.alpha = 0 } completion: { _ in
            overlay.removeFromSuperview()
        }
    }
}
