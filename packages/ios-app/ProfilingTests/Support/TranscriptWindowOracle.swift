import SwiftUI
@testable import TronMobileCore
import UIKit
@testable import TronMobile

enum TranscriptWindowOracle {
    static let tailSpacing = ChatTranscriptLayoutConstants.tailAffordanceHeight
    static let bottomBandHeight = tailSpacing + 24
    static let profilingTolerance: CGFloat = 24
    static let pinnedTolerance: CGFloat = 6

    struct Row: Sendable, Equatable {
        let windowFrame: CGRect
        let isInBottomBand: Bool
    }

    struct Bottom: Sendable, Equatable {
        let composerTop: CGFloat?
        let newestRowBottomEdge: CGFloat?
        let visibleRowFraction: CGFloat
        let isBandCovered: Bool
        let pinnedError: CGFloat?

        var clearance: CGFloat? {
            guard let composerTop, let newestRowBottomEdge else { return nil }
            return composerTop - newestRowBottomEdge
        }
    }

    struct State: Sendable, Equatable {
        let rows: [Row]
        let bottom: Bottom
        let contentHeight: CGFloat?
    }

    static func bottom(in root: UIView) -> Bottom { state(in: root).bottom }

    static func isPinned(in root: UIView, tolerance: CGFloat) -> Bool {
        guard let pinnedError = bottom(in: root).pinnedError else { return false }
        return abs(pinnedError) <= tolerance
    }

    static func state(in root: UIView) -> State {
        guard let window = root.window, let scroll = transcriptScrollView(in: root) else {
            return State(rows: [], bottom: emptyBottom, contentHeight: nil)
        }
        let windowLayer = window.layer
        let composerTop = markers(in: root)
            .first { $0.physicalID == ChatHostedNativeRowProbe.composerID }
            .map { $0.layer.convert($0.bounds, to: windowLayer).standardized.minY }
        var visible = scroll.layer.convert(scroll.bounds, to: windowLayer).standardized
            .intersection(window.bounds)
        if let composerTop, composerTop > visible.minY {
            visible = visible.intersection(CGRect(
                x: visible.minX, y: visible.minY,
                width: visible.width, height: composerTop - visible.minY
            ))
        }
        let band = composerTop.map { top in
            CGRect(
                x: visible.minX, y: top - bottomBandHeight,
                width: visible.width, height: bottomBandHeight
            )
        }
        let hasVisibleArea = !visible.isNull && visible.height > 0
        var rows: [Row] = []
        var coveredHeight: CGFloat = 0
        for marker in markers(in: scroll) where marker.window == window && !marker.isHidden {
            let frame = marker.layer.convert(marker.bounds, to: windowLayer).standardized
            guard frame.height > 0 else { continue }
            if hasVisibleArea, frame.intersects(visible) {
                coveredHeight += frame.intersection(visible).height
            }
            rows.append(Row(
                windowFrame: frame,
                isInBottomBand: band.map { frame.intersects($0) } ?? false
            ))
        }
        let newestRowBottomEdge = rows.map(\.windowFrame.maxY).max()
        let clearance = composerTop.flatMap { top in
            newestRowBottomEdge.map { top - $0 }
        }
        let bottom = Bottom(
            composerTop: composerTop,
            newestRowBottomEdge: newestRowBottomEdge,
            visibleRowFraction: hasVisibleArea
                ? min(1, max(0, coveredHeight / visible.height)) : 0,
            isBandCovered: rows.contains { $0.isInBottomBand },
            pinnedError: clearance.map(Self.pinnedError(forClearance:))
        )
        return State(rows: rows, bottom: bottom, contentHeight: scroll.contentSize.height)
    }

    static func transcriptScrollView(in root: UIView) -> UIScrollView? {
        scrollViews(in: root).filter { !($0 is UITextView) }.max {
            $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height
        }
    }

    private static func pinnedError(forClearance clearance: CGFloat) -> CGFloat {
        if clearance > tailSpacing + pinnedTolerance {
            return (tailSpacing + pinnedTolerance) - clearance
        }
        if clearance < -pinnedTolerance { return -pinnedTolerance - clearance }
        return 0
    }

    private static let emptyBottom = Bottom(
        composerTop: nil,
        newestRowBottomEdge: nil,
        visibleRowFraction: 0,
        isBandCovered: false,
        pinnedError: nil
    )

    private static func scrollViews(in view: UIView) -> [UIScrollView] {
        let current = (view as? UIScrollView).map { [$0] } ?? []
        return current + view.subviews.flatMap(scrollViews)
    }

    private static func markers(in view: UIView) -> [ChatHostedNativeRowMarker] {
        (view as? ChatHostedNativeRowMarker).map { [$0] } ?? view.subviews.flatMap { markers(in: $0) }
    }
}

