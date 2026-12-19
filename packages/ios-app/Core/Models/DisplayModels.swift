import Foundation

package enum DisplayPresentationPolicy {
    static let maximumArtifactBytes = 2 * 1_024 * 1_024 * 1_024
    static let maximumEmbeddedMediaBytes = 50 * 1_024 * 1_024

    static func eligibleSurfaces(
        for kind: DisplayKind,
        artifactSize: Int? = nil
    ) -> [DisplaySurface] {
        switch kind {
        case .image:
            [.sheet, .inline, .floating]
        case .video, .audio:
            if let artifactSize, artifactSize > maximumEmbeddedMediaBytes {
                [.sheet]
            } else {
                [.sheet, .inline, .floating]
            }
        case .markdown, .text, .code, .pdf:
            [.sheet, .inline]
        case .html:
            [.sheet, .floating]
        case .document, .webpage, .hls:
            [.sheet]
        case .browserLive, .nativeLive:
            [.sheet, .floating]
        }
    }

    package static func effectiveSurface(for display: DisplayProjection) -> DisplaySurface {
        display.presentation.requestedSurface == .inline && display.eligibleSurfaces.contains(.inline) ? .inline : .sheet
    }

    package static func invocationSurface(toolName: String?, request: JSONValue?) -> DisplaySurface? {
        guard toolName == "display", let object = request?.objectValue else { return nil }
        return object["presentation"]?.objectValue?["surface"]?.stringValue == "inline" ? .inline : .sheet
    }
}

package enum DisplayRemoteURLPolicy {
    package static func admits(_ value: String) -> Bool {
        guard value.utf8.count >= 1, value.utf8.count <= 8_192,
              let url = URL(string: value),
              url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil,
              let rawHost = url.host?.lowercased() else {
            return false
        }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard !host.isEmpty,
              host != "localhost", !host.hasSuffix(".localhost"),
              ![".local", ".internal", ".home", ".lan"].contains(where: host.hasSuffix) else {
            return false
        }
        if host.contains(":") {
            let normalized = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            let head = normalized.components(separatedBy: "::").first ?? ""
            let groups = head.isEmpty ? [] : head.split(separator: ":", omittingEmptySubsequences: false)
            let sides = normalized.components(separatedBy: "::")
            guard sides.count <= 2,
                  sides.count == 2 ? normalized.split(separator: ":").count <= 7 : normalized.split(separator: ":").count == 8,
                  sides.allSatisfy({ $0.range(of: #"^(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?$"#, options: .regularExpression) != nil })
            else { return false }
            let hextet = { (index: Int) in index < groups.count ? UInt16(groups[index], radix: 16) : 0 }
            guard let first = hextet(0), let second = hextet(1) else { return false }
            return first >= 0x2000 && first <= 0x3fff && !(first == 0x2001 && second == 0x0db8)
        }
        let components = host.split(separator: ".", omittingEmptySubsequences: false)
        guard let last = components.last,
              last.range(of: #"^(?:[0-9]+|0x[0-9a-f]*)$"#, options: .regularExpression) != nil else { return true }
        let octets = components.compactMap { label in
            label.range(of: #"^(?:0|[1-9][0-9]{0,2})$"#, options: .regularExpression) == nil ? nil : UInt8(label)
        }
        guard components.count == 4, octets.count == 4 else { return false }
        let a = Int(octets[0]), b = Int(octets[1]), c = Int(octets[2])
        return !(a == 0 || a == 10 || a == 127 || a >= 224
            || (a == 100 && b >= 64 && b <= 127)
            || (a == 169 && b == 254)
            || (a == 172 && b >= 16 && b <= 31)
            || (a == 192 && (b == 0 || b == 168))
            || (a == 198 && (b == 18 || b == 19))
            || (a == 198 && b == 51 && c == 100)
            || (a == 203 && b == 0 && c == 113))
    }
}

extension DisplayKind {
    package var isLive: Bool { self == .browserLive || self == .nativeLive }
    var liveViewCapability: String? {
        switch self {
        case .browserLive: "browser-live-view.v1"
        case .nativeLive: "native-live-view.v1"
        default: nil
        }
    }
}

extension LiveViewDescriptor {
    package var viewId: String {
        switch self { case let .tronBrowserLiveViewV1(viewId, _, _, _), let .tronNativeLiveViewV1(viewId, _, _, _): viewId }
    }
    var isNative: Bool { if case .tronNativeLiveViewV1 = self { true } else { false } }
    var isValid: Bool {
        func bounded(_ value: String, _ maximum: Int) -> Bool {
            !value.isEmpty && value.utf8.count <= maximum
                && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
        }
        switch self {
        case let .tronBrowserLiveViewV1(viewId, generation, title, fallbackText),
             let .tronNativeLiveViewV1(viewId, generation, title, fallbackText):
            return bounded(viewId, 200) && bounded(generation, 200) && bounded(title, 256) && bounded(fallbackText, 4_096)
        }
    }
    package var generation: String {
        switch self { case let .tronBrowserLiveViewV1(_, generation, _, _), let .tronNativeLiveViewV1(_, generation, _, _): generation }
    }
}

extension DisplayProjection {
    package var presentationIdentity: String {
        if let liveView {
            let producer = kind == .nativeLive ? "native" : "browser"
            return "\(producer):\(liveView.viewId):\(liveView.generation)"
        }
        return "\(displayId):\(revision)"
    }
}
