import SwiftUI
import TronMobileCore

struct TronListTag: Hashable, Sendable {
    let text: String
}

struct TronListStatus: Equatable {
    let text: String
    let tone: Color
    var live = false
}

enum TronListLeading: Equatable {
    case icon(String, Color)
    case ordinal(Int)
}

struct TronListRowContent: Equatable {
    var leading: TronListLeading?
    let title: String
    var preview = false
    var status: TronListStatus?
    var subtext: String?
    var monoSubtext = false
    var tagsBesideText = false
    var tags: [TronListTag] = []
    var timestamp: String?
    var accessibilityHint: String?
    var accessibilityValueHoldsDetails = false
    var detailLines: [String] = []
    var accessibilityValueOverride: String?

    private var details: [String] {
        [status?.text, subtext, tags.map(\.text).joined(separator: ", "), timestamp]
            .compactMap { $0 }.filter { !$0.isEmpty }
    }
    var accessibilityLabelText: String {
        accessibilityValueHoldsDetails ? title : ([title] + details).joined(separator: ", ")
    }
    var accessibilityValueText: String {
        accessibilityValueOverride ?? (accessibilityValueHoldsDetails ? details.joined(separator: ", ") : "")
    }
}

enum TronListMetrics {
    static let horizontalPadding: CGFloat = 14
    static let verticalPadding: CGFloat = 10
    static let slotGap: CGFloat = 12
    static let lineGap: CGFloat = 4
    static let leadingWidth: CGFloat = 26
    static let iconSize: CGFloat = 18
    static let minimumHeight: CGFloat = 48
    static let feedGap: CGFloat = 8
    static let cornerRadius: CGFloat = 16
    static let sectionGap: CGFloat = 18
    static let headerGap: CGFloat = 8
}

struct TronListRow: View {
    let content: TronListRowContent
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(_ content: TronListRowContent) { self.content = content }

    var body: some View {
        HStack(alignment: .center, spacing: TronListMetrics.slotGap) {
            if let leading = content.leading { TronListLeadingView(leading: leading) }
            VStack(alignment: .leading, spacing: TronListMetrics.lineGap) {
                titleLine
                ForEach(content.detailLines, id: \.self) { line in
                    Text(line)
                        .font(TronTypography.subheadline)
                        .foregroundStyle(Color.tronPrimary)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !tagsBesideText { subtitle }
                if !tagsOnTitleLine && !timeOnTitleLine && (!content.tags.isEmpty || content.timestamp != nil) { metadataLine }
            }
        }
        .padding(.horizontal, TronListMetrics.horizontalPadding)
        .padding(.vertical, TronListMetrics.verticalPadding)
        .frame(maxWidth: .infinity, minHeight: TronListMetrics.minimumHeight, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(content.accessibilityLabelText)
        .accessibilityValue(content.accessibilityValueText)
        .accessibilityHint(content.accessibilityHint ?? "")
    }

    private var tagsBesideText: Bool { tagsOnTitleLine && content.tagsBesideText }

    @ViewBuilder private var subtitle: some View {
        if let subtext = content.subtext, !subtext.isEmpty {
            Text(subtext)
                .font(content.monoSubtext ? TronTypography.code(size: TronTypography.sizeSecondary) : TronTypography.subheadline)
                .foregroundStyle(Color.tronPrimary)
                .lineLimit(content.monoSubtext ? 1 : 2)
                .truncationMode(content.monoSubtext ? .middle : .tail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var taggedTitle: some View {
        VStack(alignment: .leading, spacing: TronListMetrics.lineGap) {
            titleText
            if tagsBesideText { subtitle }
        }
    }

    private var tagsOnTitleLine: Bool { content.status == nil && content.timestamp == nil && !content.tags.isEmpty }
    private var timeOnTitleLine: Bool {
        content.status == nil && content.tags.isEmpty && content.timestamp != nil && (content.subtext ?? "").isEmpty
            && content.detailLines.isEmpty && !dynamicTypeSize.isAccessibilitySize
    }

    @ViewBuilder private var titleLine: some View {
        if timeOnTitleLine, let timestamp = content.timestamp {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                titleText
                timestampText(timestamp).tronListMarker(.metadata)
            }
        } else if tagsOnTitleLine {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: tagsBesideText ? .center : .top, spacing: 10) { taggedTitle; trailingTags }
                VStack(alignment: .leading, spacing: TronListMetrics.lineGap) { taggedTitle; trailingTags }
            }
        } else {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                : AnyLayout(HStackLayout(alignment: .top, spacing: 10))
            layout {
                titleText
                if let status = content.status {
                    TronListStatusPill(status: status).tronListMarker(.status)
                }
            }
        }
    }

    private var trailingTags: some View {
        HStack(spacing: 6) {
            ForEach(Array(content.tags.enumerated()), id: \.offset) { _, tag in TronTagPill(text: tag.text, accent: .tronAccent).fixedSize() }
        }
        .tronListMarker(.tags)
    }

    private var titleText: some View {
        Text(content.title)
            .font(TronTypography.sans(size: TronTypography.sizeBody, weight: content.preview ? .regular : .semibold))
            .foregroundStyle(Color.tronPrimary)
            .lineLimit(content.preview ? 3 : timeOnTitleLine ? 1 : 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tronListMarker(.title)
    }

    private var metadataLine: some View {
        HStack(alignment: .center, spacing: 8) {
            TronListTags(tags: content.tags).frame(maxWidth: .infinity, alignment: .leading)
            if let timestamp = content.timestamp { timestampText(timestamp) }
        }
        .padding(.top, 2)
        .tronListMarker(.metadata)
    }

    private func timestampText(_ timestamp: String) -> some View {
        Text(timestamp)
            .font(TronTypography.bodySM)
            .foregroundStyle(Color.tronTextMuted)
            .monospacedDigit()
            .lineLimit(1)
            .fixedSize()
    }

}

private struct TronListLeadingView: View {
    let leading: TronListLeading
    var body: some View {
        Group {
            switch leading {
            case .icon(let symbol, let tone):
                Image(systemName: symbol)
                    .font(.system(size: TronListMetrics.iconSize, weight: .medium))
                    .foregroundStyle(tone)
            case .ordinal(let number):
                Text(number.formatted())
                    .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.tronPrimary)
                    .frame(width: 24, height: 24)
                    .overlay(Circle().strokeBorder(Color.tronAccent, lineWidth: 1.5))
            }
        }
        .frame(width: TronListMetrics.leadingWidth)
        .tronListMarker(.leading)
    }
}

struct TronListStatusPill: View {
    let status: TronListStatus
    var body: some View {
        HStack(spacing: 5) {
            if status.live { Circle().fill(status.tone).frame(width: 6, height: 6) }
            Text(status.text)
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .lineLimit(1)
        }
        .foregroundStyle(status.tone)
        .padding(.horizontal, 9).padding(.vertical, 3)
        .background(TronPillShape().fill(status.tone.opacity(0.15)))
        .overlay(TronPillShape().strokeBorder(status.tone.opacity(0.3), lineWidth: 0.5))
        .fixedSize()
    }
}

struct TronListTags: View {
    let tags: [TronListTag]
    var body: some View {
        ViewThatFits(in: .horizontal) {
            ForEach(Array(stride(from: tags.count, through: 0, by: -1)), id: \.self) { count in
                HStack(spacing: 5) {
                    ForEach(Array(tags.prefix(count).enumerated()), id: \.offset) { _, tag in TronListTagPill(tag: tag) }
                }
            }
        }
        .tronListMarker(.tags)
    }
}

struct TronListTagPill: View {
    let tag: TronListTag
    var body: some View {
        Text(tag.text)
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .medium))
            .foregroundStyle(Color.tronPrimary)
            .lineLimit(1)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.tronPrimary.opacity(0.06)))
            .fixedSize()
    }
}

struct TronTagPill: View {
    var icon: String?
    let text: String
    let accent: Color

    var body: some View {
        HStack(spacing: 5) {
            if let icon {
                Image(systemName: icon)
                    .font(TronTypography.sans(size: 13, weight: .semibold))
                    .frame(minHeight: 13)
                    .accessibilityHidden(true)
            }
            Text(text)
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .lineLimit(2)
                .multilineTextAlignment(.leading)
        }
        .foregroundStyle(accent)
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .glassEffect(.regular, in: TronPillShape())
    }
}

struct TronListSectionHeader: View {
    let title: String
    let count: Int
    @Environment(\.tronSettingsVisualTheme) private var theme

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(TronTypography.sheetSectionHeader).foregroundStyle(Color.tronAccent)
            Spacer(minLength: 8)
            Text(count.formatted()).font(TronTypography.bodySM).foregroundStyle(Color.tronPrimary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

struct TronListDivider: View {
    let inset: CGFloat
    var body: some View {
        Rectangle().fill(Color.tronPrimary.opacity(0.09)).frame(height: 0.5)
            .padding(.leading, inset)
            .accessibilityHidden(true)
    }
}

struct TronListButton<Menu: View>: View {
    let content: TronListRowContent
    let identifier: String
    let action: () -> Void
    @ViewBuilder let menu: () -> Menu

    init(_ content: TronListRowContent, identifier: String, action: @escaping () -> Void,
         @ViewBuilder menu: @escaping () -> Menu = { EmptyView() }) {
        self.content = content; self.identifier = identifier; self.action = action; self.menu = menu
    }

    var body: some View {
        Button(action: action) { TronListRow(content) }
            .buttonStyle(.plain)
            .accessibilityLabel(content.accessibilityLabelText)
            .accessibilityValue(content.accessibilityValueText)
            .accessibilityHint(content.accessibilityHint ?? "")
            .contextMenu { menu() }
            .accessibilityIdentifier(identifier)
            .tronListMarkers(identifier)
    }
}

struct TronFeedCard<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        content()
            .tronScrollSurface(cornerRadius: TronListMetrics.cornerRadius)
            .environment(\.tronSettingsVisualTheme, nil)
    }
}

struct TronListCard<Menu: View>: View {
    let content: TronListRowContent
    let identifier: String
    let action: () -> Void
    @ViewBuilder let menu: () -> Menu

    init(_ content: TronListRowContent, identifier: String, action: @escaping () -> Void,
         @ViewBuilder menu: @escaping () -> Menu = { EmptyView() }) {
        self.content = content; self.identifier = identifier; self.action = action; self.menu = menu
    }

    var body: some View {
        TronFeedCard { TronListButton(content, identifier: identifier, action: action, menu: menu) }
            .tronListMarker(.container)
            .tronListMarkers("\(identifier)-card")
    }
}

enum TronFeedTail: Equatable {
    case idle
    case loading
    case failed(String)
    case end(String)
}

struct TronFeedStateRow: View {
    let tail: TronFeedTail
    var retry: () -> Void = {}
    var body: some View {
        switch tail {
        case .idle: Color.clear.frame(height: 1).accessibilityHidden(true)
        case .loading:
            TronFeedCard {
                TronLoadingState(label: "Loading more…").frame(minHeight: 52)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("feed-loading")
        case .failed(let message):
            TronFeedCard {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(Color.tronAmber)
                    Text(message).font(TronTypography.settingsRowSubtext).foregroundStyle(Color.tronPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button(action: retry) { TronInlineActionLabel("Retry", accent: .tronAccent) }
                        .buttonStyle(.plain).accessibilityIdentifier("feed-retry")
                }
                .padding(.horizontal, TronListMetrics.horizontalPadding).frame(minHeight: 52)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("feed-error")
        case .end(let text):
            HStack(spacing: 10) {
                TronListDivider(inset: 0)
                Text(text).font(TronTypography.bodySM).foregroundStyle(Color.tronPrimary).fixedSize()
                TronListDivider(inset: 0)
            }
            .padding(.vertical, 12).padding(.horizontal, 4)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("feed-end")
        }
    }
}

@MainActor @Observable
final class TronFeedPosition {
    var newest: Int?
    var oldest: Int?
    var overflows = false
}

struct TronFeedPositionChip: View {
    static let target: CGFloat = 44
    static let minimumPresentedScale: CGFloat = 0.9
    static let height: CGFloat = target + 4
    let position: TronFeedPosition
    let total: Int?
    let totalIsExact: Bool
    let jump: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.tronSheetFitsContent) private var fits
    @Environment(\.tronSettingsVisualTheme) private var theme
    @State private var presentedScale: CGFloat = 1

    var body: some View {
        if position.overflows, !fits, let newest = position.newest, let oldest = position.oldest {
            let low = min(newest, oldest), high = max(newest, oldest)
            Button(action: jump) {
                HStack(spacing: 8) {
                    Text("Items \(low.formatted())–\(high.formatted())\(total.map { " of \($0.formatted())\(totalIsExact ? "" : "+")" } ?? "")")
                        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                        .foregroundStyle(Color.tronPrimary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    if let total, !dynamicTypeSize.isAccessibilitySize {
                        bar(low: low, high: high, total: total)
                    }
                    Image(systemName: "arrow.up").font(.system(size: 11, weight: .bold)).foregroundStyle(TronSheetTint.resolve(nil, theme: theme))
                }
                .monospacedDigit()
                .padding(.horizontal, 13).padding(.vertical, 6).frame(minHeight: 30)
                .glassEffect(.regular.interactive(), in: Capsule())
                .background(Color.tronSurfaceElevated, in: Capsule())
                .frame(minWidth: Self.target, minHeight: (Self.target / presentedScale).rounded(.up))
                .onGeometryChange(for: CGFloat.self) { proxy in
                    guard proxy.size.width > 0 else { return 1 }
                    return min(1, max(proxy.frame(in: .global).width / proxy.size.width, Self.minimumPresentedScale))
                } action: { presentedScale = $0 }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16).padding(.bottom, 4)
            .accessibilityLabel("Items \(low.formatted()) to \(high.formatted())\(total.map { " of \(totalIsExact ? "" : "at least ")\($0.formatted())" } ?? "")")
            .accessibilityHint("Jumps to the newest entry")
            .accessibilityIdentifier("feed-position-chip")
        }
    }

    private func bar(low: Int, high: Int, total: Int) -> some View {
        let start = Double(max(0, low - 1)) / Double(max(total, 1))
        let length = max(Double(high - low + 1) / Double(max(total, 1)), 0.04)
        return Capsule().fill(Color.tronPrimary.opacity(0.1)).frame(width: 44, height: 4)
            .overlay(alignment: .leading) {
                Capsule().fill(TronSheetTint.resolve(nil, theme: theme)).frame(width: 44 * min(length, 1), height: 4)
                    .offset(x: 44 * min(start, 1 - min(length, 1)))
            }
            .accessibilityHidden(true)
    }
}

struct TronFeedEmptyState<Header: View, Placeholder: View>: View {
    let identifier: String
    @ViewBuilder let header: () -> Header
    @ViewBuilder let placeholder: () -> Placeholder

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                header()
                VStack(spacing: TronListMetrics.feedGap) { placeholder() }
                    .frame(maxWidth: .infinity)
            }
            .tronSheetContentInsets(top: 4)
        }
        .tronScrollEdgeChrome()
        .accessibilityIdentifier(identifier)
    }
}

struct TronFeedStack<Content: View>: View {
    let eager: Bool
    @ViewBuilder let content: () -> Content

    var body: some View {
        if eager {
            VStack(alignment: .leading, spacing: TronListMetrics.feedGap) { content() }.scrollTargetLayout()
        } else {
            LazyVStack(alignment: .leading, spacing: TronListMetrics.feedGap) { content() }.scrollTargetLayout()
        }
    }
}

struct TronFeedRow<Item: Identifiable>: Identifiable {
    let item: Item
    let position: Int
    var id: Item.ID { item.id }

    static func unique(_ items: some Sequence<Item>) -> [Self] {
        var seen = Set<Item.ID>()
        var rows: [Self] = []
        for item in items where seen.insert(item.id).inserted {
            rows.append(Self(item: item, position: rows.count + 1))
        }
        return rows
    }
}

struct TronFeed<Item: Identifiable, Header: View, Row: View>: View where Item.ID: Hashable & Sendable {
    let items: [Item]
    let identifier: String
    let ordinal: (Item) -> Int
    let total: Int?
    var totalIsExact = true
    let tail: TronFeedTail
    let loadMore: () -> Void
    let retry: () -> Void
    @ViewBuilder let header: () -> Header
    @ViewBuilder let row: (Item) -> Row

    var body: some View {
        let trigger = items.count > 5 ? items[items.count - 5].id : items.last?.id
        TronFeedScroll(identifier: identifier, ordinals: Dictionary(items.map { ($0.id, ordinal($0)) }, uniquingKeysWith: { first, _ in first }),
                       first: items.first?.id, total: total, totalIsExact: totalIsExact) {
            header()
            ForEach(items) { item in
                row(item)
                    .id(item.id)
                    .onAppear { if item.id == trigger { loadMore() } }
            }
            TronFeedStateRow(tail: tail, retry: retry)
                .onAppear { if tail == .idle { loadMore() } }
        }
    }
}

struct TronFeedScroll<ID: Hashable & Sendable, Content: View>: View {
    let identifier: String
    let ordinals: [ID: Int]
    let first: ID?
    let total: Int?
    var totalIsExact = true
    @ViewBuilder let content: () -> Content
    @State private var position = TronFeedPosition()
    @Environment(\.tronSheetFitsContent) private var fits
    @ScaledMetric(relativeTo: .caption) private var chipRoom = TronFeedPositionChip.height

    private var measureAllRows: Bool {
        guard fits, TronSheetStage.isEnabled else { return fits }
        return CGFloat(ordinals.count - 1) * TronListMetrics.feedGap < TronSheetStage.maximumHeight
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                TronFeedStack(eager: measureAllRows) { content() }
                    .tronSheetContentInsets(top: 4)
            }
            .safeAreaPadding(.bottom, fits ? 0 : chipRoom)
            .accessibilityIdentifier(identifier)
            .tronScrollEdgeChrome()
            .overlay(alignment: .bottom) {
                TronFeedPositionChip(position: position, total: total, totalIsExact: totalIsExact) {
                    guard let first else { return }
                    withAnimation(.snappy) { reader.scrollTo(first, anchor: .top) }
                }
            }
            .onScrollGeometryChange(for: Bool.self) {
                $0.contentInsets.top + $0.contentSize.height + $0.contentInsets.bottom > $0.containerSize.height + 0.5
            } action: { _, overflows in position.overflows = overflows }
            .onScrollTargetVisibilityChange(idType: ID.self, threshold: 0.3) { visible in
                let values = visible.compactMap { ordinals[$0] }
                guard let newest = values.max(), let oldest = values.min(),
                      newest != position.newest || oldest != position.oldest else { return }
                position.newest = newest; position.oldest = oldest
            }
        }
    }
}

enum TronFeedOrdinals {
    static func of<ID: Hashable>(_ ids: some Sequence<ID>) -> [ID: Int] {
        Dictionary(ids.enumerated().map { ($1, $0 + 1) }, uniquingKeysWith: { first, _ in first })
    }
}

enum TronListMarkerKind: String { case leading, status, tags, title, metadata, subtext, container, action }

private struct TronListMarkerKey: PreferenceKey {
    static let defaultValue: [TronListMarkerKind: Anchor<CGRect>] = [:]
    static func reduce(value: inout [TronListMarkerKind: Anchor<CGRect>], nextValue: () -> [TronListMarkerKind: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

extension View {
    func tronListMarker(_ kind: TronListMarkerKind) -> some View {
        #if HOSTED_TEST
        anchorPreference(key: TronListMarkerKey.self, value: .bounds) { [kind: $0] }
        #else
        self
        #endif
    }

    func tronListMarkers(_ identifier: String) -> some View {
        #if HOSTED_TEST
        overlayPreferenceValue(TronListMarkerKey.self) { anchors in
            GeometryReader { proxy in
                ForEach(Array(anchors.keys), id: \.rawValue) { kind in
                    let rect = proxy[anchors[kind]!]
                    Color.clear.frame(width: rect.width, height: rect.height)
                        .offset(x: rect.minX, y: rect.minY)
                        .accessibilityElement()
                        .accessibilityLabel(kind.rawValue)
                        .accessibilityIdentifier("\(identifier)-\(kind.rawValue)")
                        .allowsHitTesting(false)
                }
            }
        }
        #else
        self
        #endif
    }
}

struct TronDateSection<Item>: Identifiable {
    let id: String
    let title: String
    var items: [Item]
}

enum TronDateSections {
    static func group<Item>(_ items: some Sequence<Item>, date: (Item) -> Date?, title: (Date) -> String) -> [TronDateSection<Item>] {
        var sections: [TronDateSection<Item>] = []
        for item in items {
            let name = date(item).map(title) ?? "Undated"
            if sections.last?.title == name { sections[sections.count - 1].items.append(item) }
            else { sections.append(TronDateSection(id: "\(sections.count)-\(name)", title: name, items: [item])) }
        }
        return sections
    }

    static func day(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "Yesterday" }
        let sameYear = calendar.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.weekday(.abbreviated).month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
    }

    static func recency(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        if days <= 0 { return "Today" }
        if days == 1 { return "Yesterday" }
        if days <= 7 { return "Previous 7 Days" }
        if days <= 30 { return "Previous 30 Days" }
        let sameYear = calendar.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.month(.wide) : .dateTime.month(.wide).year())
    }
}

enum TronListTime {
    static func short(_ date: Date, now: Date = .now) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 && seconds > -60 { return "now" }
        if seconds > 0 && seconds < 3_600 { return "\(Int(seconds / 60))m ago" }
        if seconds > 0 && seconds < 86_400 { return "\(Int(seconds / 3_600))h ago" }
        let sameYear = Calendar.current.isDate(date, equalTo: now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
    }

    static func short(iso: String?, now: Date = .now) -> String? {
        guard let iso, let date = GatewayTimestamp.parse(iso) else { return nil }
        return short(date, now: now)
    }

    static func short(milliseconds: Int, now: Date = .now) -> String {
        short(Date(timeIntervalSince1970: Double(milliseconds) / 1_000), now: now)
    }
}
