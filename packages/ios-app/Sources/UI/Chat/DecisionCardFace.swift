import SwiftUI
import TronMobileCore

enum DecisionPresentation {
    static let cornerRadius: CGFloat = 18

    @MainActor static func cardShape(fitted: Bool) -> AnyShape {
        guard fitted, TronSheetStage.isEnabled else { return TronSurfaceShape.resolve(cornerRadius: cornerRadius, inFittedSheet: fitted) }
        let bottom = max(TronSheetStage.bottomRadius(keyboardLifted: TronSheetKeyboard.shared.overlapsKeyWindow) - TronSheetLayout.inset, cornerRadius)
        return AnyShape(UnevenRoundedRectangle(cornerRadii: RectangleCornerRadii(topLeading: cornerRadius, bottomLeading: bottom,
                                                                                 bottomTrailing: bottom, topTrailing: cornerRadius), style: .continuous))
    }

    static func color(_ category: DecisionCategory) -> Color {
        switch category {
        case .taste: .tronPurple
        case .land: .tronSuccess
        case .spend, .publish, .delete, .delivery, .access, .personal: .tronAmber
        case .deviceTest, .handsOn: .tronBlue
        default: .tronTextMuted
        }
    }

    static func label(_ category: DecisionCategory) -> String {
        switch category {
        case .deviceTest: "Device test"
        case .handsOn: "Hands-on"
        default: category.rawValue.prefix(1).uppercased() + category.rawValue.dropFirst()
        }
    }

    static func poster(_ decision: Decision) -> String {
        decision.poster.taskId ?? (decision.kind == .tap || decision.kind == .rule ? "Change card" : "A chat")
    }

    static func cardBacked(_ decision: Decision) -> Bool { decision.kind == .tap || decision.kind == .rule }
    static func swipeAnswers(_ decision: Decision) -> Bool { !cardBacked(decision) && decision.category != .taste }

    #if HOSTED_TEST
    static var tasteVariant: String? { UserDefaults.standard.string(forKey: "tasteAffordance") }
    #else
    static let tasteVariant: String? = nil
    #endif
    static func tasteChip(_ decision: Decision) -> Bool {
        decision.category == .taste && !cardBacked(decision) && decision.state == .open && ["A", "C"].contains(tasteVariant)
    }
    static func holdsRightSwipe(_ decision: Decision) -> Bool {
        decision.category == .taste && !cardBacked(decision) && ["B", "C"].contains(tasteVariant)
    }

    static func emphasis(_ optionID: String, in decision: Decision, selection: String?, swipe: Double) -> Double {
        guard decision.state == .open else { return decision.answer?.optionId == optionID ? 1 : 0 }
        let swipe = min(max(swipe, 0), 1)
        let selected: Double = selection == optionID ? 1 : 0
        return optionID == decision.recommended ? max(selected, swipe) : selected * (1 - swipe)
    }

    static func waiting(_ decision: Decision) -> String? {
        guard let task = decision.waitingTask else { return nil }
        return ["Worker waiting", task.title, TronListTime.short(iso: task.since)].compactMap { $0 }.joined(separator: " · ")
    }

    static func images(_ decision: Decision) -> [String] {
        decision.evidence.compactMap { item -> String? in if case .image(let name, _, _) = item { return name }; return nil }
    }

    static func state(_ decision: Decision) -> String {
        switch decision.state {
        case .answered: decision.delivery?.state == .pending ? "Waiting to deliver" : "Delivered"
        case .expired: "Expired"
        case .withdrawn: "Withdrawn"
        case .superseded: "Superseded"
        case .open: "Open"
        }
    }

    static func answerLine(_ decision: Decision) -> String? {
        guard let answer = decision.answer else { return nil }
        let label = decision.options.first { $0.id == answer.optionId }?.label
        return [label, answer.text.map { "“\($0)”" }].compactMap { $0 }.joined(separator: " · ")
    }
}

struct DecisionCardFace: View {
    let decision: Decision
    let submitting: Bool
    @Binding var note: String
    let selection: String?
    let swipe: Double
    let onInfo: () -> Void
    let onSelect: (DecisionOption) -> Void
    let onSubmit: () -> Void
    let onOpenCard: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            meta
            DecisionWaitingBadge(decision: decision)
            Text(decision.title)
                .font(TronTypography.headline)
                .foregroundStyle(Color.tronTextPrimary)
                .accessibilityAddTraits(.isHeader)
            Text(decision.question)
                .font(TronTypography.sans(size: TronTypography.sizeBody))
                .foregroundStyle(Color.tronTextPrimary)
            if !decision.context.isEmpty {
                Text(decision.context)
                    .font(TronTypography.sans(size: TronTypography.sizeBody))
                    .foregroundStyle(Color.tronTextSecondary)
            }
            DecisionBlocksLine(decision: decision)
            evidence
            if !decision.sources.isEmpty {
                Button(action: onInfo) {
                    Text("\(decision.sources.count) source\(decision.sources.count == 1 ? "" : "s") in details")
                        .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                        .foregroundStyle(Color.tronPrimary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("decision-sources-\(decision.id)")
            }
            if DecisionPresentation.cardBacked(decision) {
                Button(action: onOpenCard) {
                    Label("Review the exact card", systemImage: "checkmark.shield")
                        .font(TronTypography.buttonSM)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.tronPrimary)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronPrimary.opacity(0.12)))
                .disabled(decision.state != .open)
                .accessibilityIdentifier("decision-open-card-\(decision.id)")
            } else {
                VStack(spacing: 8) {
                    ForEach(decision.options, id: \.id) { option in optionRow(option) }
                }
                if decision.state == .open {
                    HStack(spacing: 8) {
                        Image(systemName: "pencil").foregroundStyle(Color.tronTextMuted)
                        TextField("Add a note", text: $note, axis: .vertical)
                            .font(TronTypography.sans(size: TronTypography.sizeBody))
                            .accessibilityIdentifier("decision-note-\(decision.id)")
                    }
                    .padding(12)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronSurfaceElevated.opacity(0.55)))
                    if selection != nil { submit }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-card-\(decision.id)")
    }

    private var meta: some View {
        HStack(spacing: 6) {
            Circle().fill(DecisionPresentation.color(decision.category)).frame(width: 6, height: 6)
            Text(DecisionPresentation.label(decision.category))
                .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                .foregroundStyle(DecisionPresentation.color(decision.category))
            Text("· \(DecisionPresentation.poster(decision))")
                .font(TronTypography.sans(size: TronTypography.sizeBodySM))
                .foregroundStyle(Color.tronTextMuted)
                .lineLimit(1)
            if DecisionPresentation.tasteChip(decision) { tasteChip }
            Spacer(minLength: 4)
            if let age = TronListTime.short(iso: decision.createdAt) {
                Text(age).font(TronTypography.sans(size: TronTypography.sizeBodySM)).foregroundStyle(Color.tronTextMuted)
            }
            Button(action: onInfo) {
                Image(systemName: "info.circle")
                    .font(TronTypography.sans(size: 18))
                    .foregroundStyle(Color.tronPrimary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.vertical, -12)
            .padding(.trailing, -10)
            .accessibilityLabel("Details")
            .accessibilityIdentifier("decision-info-\(decision.id)")
        }
    }

    private var tasteChip: some View {
        Label("Your call", systemImage: "paintpalette.fill")
            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
            .foregroundStyle(Color.tronPurple)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(Capsule().fill(Color.tronPurple.opacity(0.14)))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Your call")
            .accessibilityHint("A taste decision: pick an option and submit. Swiping right does not answer it.")
            .accessibilityIdentifier("decision-taste-\(decision.id)")
    }

    @ViewBuilder private var evidence: some View {
        if !DecisionPresentation.images(decision).isEmpty { DecisionEvidenceImages(decision: decision) }
        ForEach(decision.evidence.indices, id: \.self) { index in
            if case .text(let text) = decision.evidence[index] {
                Text(text)
                    .font(TronFont.mono(13))
                    .lineSpacing(3)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.tronSurfaceElevated.opacity(0.7)))
            }
        }
    }

    private var submit: some View {
        Button(action: onSubmit) {
            HStack(spacing: 8) {
                if submitting { TronPulseLoadingIndicator(accent: .white, size: 14) }
                Text("Submit")
            }
            .font(TronTypography.buttonSM)
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronPrimary))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(submitting)
        .accessibilityIdentifier("decision-submit-\(decision.id)")
    }

    private func optionRow(_ option: DecisionOption) -> some View {
        let recommended = option.id == decision.recommended
        let emphasis = DecisionPresentation.emphasis(option.id, in: decision, selection: selection, swipe: swipe)
        return Button { onSelect(option) } label: {
            HStack(alignment: .top, spacing: 10) {
                ZStack {
                    Image(systemName: "circle").foregroundStyle(Color.tronTextMuted).opacity(1 - emphasis)
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.tronPrimary).opacity(emphasis)
                }
                .font(TronTypography.sans(size: 20))
                VStack(alignment: .leading, spacing: 3) {
                    Text(option.label)
                        .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                        .foregroundStyle(Color.tronTextPrimary)
                    (recommended
                        ? Text("Recommended").font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold)).foregroundColor(.tronPrimary)
                            + Text(" · \(option.consequence)").font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronTextSecondary)
                        : Text(option.consequence).font(TronTypography.sans(size: TronTypography.sizeBody3)).foregroundColor(.tronTextSecondary))
                }
                Spacer(minLength: 0)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronPrimary.opacity(0.12 * emphasis)))
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.tronSurfaceElevated.opacity(0.55)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.tronPrimary.opacity(0.35 * emphasis), lineWidth: 1))
            .animation(.interactiveSpring(response: 0.18, dampingFraction: 0.86), value: emphasis)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(decision.state != .open || submitting)
        .accessibilityLabel(recommended ? "\(option.label), recommended" : option.label)
        .accessibilityValue(option.consequence)
        .accessibilityAddTraits(emphasis >= 1 ? .isSelected : [])
        .accessibilityIdentifier("decision-option-\(decision.id)-\(option.id)")
    }
}

struct DecisionWaitingBadge: View {
    let decision: Decision

    var body: some View {
        if let text = DecisionPresentation.waiting(decision) {
            ViewThatFits(in: .horizontal) {
                pill(text, lines: 1, shape: Capsule())
                pill(text, lines: 2, shape: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("decision-waiting-\(decision.id)")
        }
    }

    private func pill(_ text: String, lines: Int, shape: some Shape) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "hourglass").accessibilityHidden(true)
            Text(text).lineLimit(lines).fixedSize(horizontal: lines == 1, vertical: false)
        }
        .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
        .foregroundStyle(Color.tronAmber)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(shape.fill(Color.tronAmber.opacity(0.14)))
    }
}

struct DecisionBlocksLine: View {
    let decision: Decision

    var body: some View {
        if decision.waitingTask != nil {
            Label(decision.blocks.text, systemImage: "pause.circle")
                .font(TronTypography.sans(size: TronTypography.sizeBody3, weight: .semibold))
                .foregroundStyle(Color.tronAmber)
        } else {
            Text("Blocks: \(decision.blocks.text)")
                .font(TronTypography.sans(size: TronTypography.sizeBody3))
                .foregroundStyle(Color.tronTextSecondary)
        }
    }
}

struct DecisionEvidenceImages: View {
    let decision: Decision
    var vertical = false
    @State private var loaded: [String: UIImage] = [:]
    @State private var failed: Set<String> = []
    @State private var preview: Preview?

    private struct Preview: Identifiable {
        let id: String
        let images: [(name: String, image: UIImage)]
    }

    var body: some View {
        let names = DecisionPresentation.images(decision)
        (vertical ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))) {
            ForEach(names, id: \.self) { name in
                DecisionEvidenceImage(decisionID: decision.id, name: name, image: $loaded[name], failed: Binding(
                    get: { failed.contains(name) }, set: { if $0 { failed.insert(name) } })) {
                    guard names.allSatisfy({ loaded[$0] != nil || failed.contains($0) }) else { return }
                    preview = Preview(id: name, images: names.compactMap { name in loaded[name].map { (name, $0) } })
                }
            }
        }
        .tronManagedSheet(item: $preview, instance: decision.id, identity: { "decision.evidence.\(decision.id).\($0.id)" }) { request in
            DecisionEvidenceViewer(images: request.images, selection: request.id)
        }
    }
}

private struct DecisionEvidenceViewer: View {
    let images: [(name: String, image: UIImage)]
    @State var selection: String

    var body: some View {
        TabView(selection: $selection) {
            ForEach(Array(images.enumerated()), id: \.element.name) { index, item in
                AttachmentImagePreviewSheet(image: item.image, title: images.count == 1 ? "Evidence" : "Evidence \(index + 1) of \(images.count)")
                    .tag(item.name)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: images.count > 1 ? .always : .never))
    }
}

private struct DecisionEvidenceImage: View {
    @Environment(AppModel.self) private var model
    let decisionID: String
    let name: String
    @Binding var image: UIImage?
    @Binding var failed: Bool
    let onOpen: () -> Void

    var body: some View {
        if !failed {
            Button { if image != nil { onOpen() } } label: {
                VStack(spacing: 0) {
                    if let image {
                        Image(uiImage: image).resizable().scaledToFill()
                    } else {
                        TronLoadingPlaceholder(label: "Loading evidence image") { Color.tronSurfaceElevated }
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 84)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .task(id: "\(decisionID)/\(name)") {
                guard image == nil else { return }
                if let file = try? await model.decisionEvidence(decisionID, name: name),
                   let data = Data(base64Encoded: file.data), let loaded = UIImage(data: data) {
                    image = loaded
                } else {
                    failed = true
                }
            }
            .accessibilityAddTraits(.isImage)
            .accessibilityLabel("Evidence image")
            .accessibilityHint("Opens full size")
            .accessibilityIdentifier(image == nil ? "" : "decision-evidence-loaded")
        }
    }
}

struct DecisionSurface<Content: View>: View {
    var height: CGFloat? = nil
    var front = true
    @ViewBuilder let content: () -> Content
    @Environment(\.tronSheetFitsContent) private var fits

    var body: some View {
        let shape = DecisionPresentation.cardShape(fitted: fits)
        content()
            .transaction { $0.animation = nil }
            .padding(18)
            .modifier(TronSheetLastSurfaceClearance(radius: DecisionPresentation.cornerRadius, enabled: front))
            .frame(height: height, alignment: .top)
            .clipShape(shape)
            #if HOSTED_TEST
            .background { Color.clear.accessibilityElement().accessibilityIdentifier(fits ? "tron-sheet-surface.concentric" : "tron-sheet-surface") }
            #endif
            .background(shape.fill(Color.tronSurface))
            .overlay(shape.stroke(Color.tronTextMuted.opacity(0.15), lineWidth: 0.5))
            .shadow(color: .black.opacity(0.10), radius: 14, y: 6)
    }
}
