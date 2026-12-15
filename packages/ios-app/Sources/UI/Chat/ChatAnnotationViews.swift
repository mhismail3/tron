import SwiftUI

enum ChatAnnotationPresentation {
    static let icon = "text.quote"
    static let tone: ChatNotificationTone = .warning
    static let kindTitle = "Annotation"
    static let maximumTitleLength = 28

    @MainActor static var accent: Color { tone.surfaceColor }

    static func title(for annotation: ChatAnnotation) -> String {
        let flattened = annotation.quote
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard flattened.count > maximumTitleLength else { return "“\(flattened)”" }
        return "“\(flattened.prefix(maximumTitleLength).trimmingCharacters(in: .whitespaces))…”"
    }
}

struct ComposerAnnotationChip: View {
    let annotation: ChatAnnotation
    let onSave: (String) -> Void
    let onRemove: () -> Void
    @State private var showsDetail = false

    var body: some View {
        let title = ChatAnnotationPresentation.title(for: annotation)
        ComposerStagedChip(
            icon: ChatAnnotationPresentation.icon,
            title: title,
            tone: ChatAnnotationPresentation.tone,
            accent: ChatAnnotationPresentation.accent,
            openLabel: "Show annotation, \(title)",
            removeLabel: "Remove annotation, \(title)",
            onOpen: { showsDetail = true },
            onRemove: onRemove
        ) {
            EmptyView()
        }
        .tronManagedSheet(
            isPresented: $showsDetail,
            identity: "composer.annotation.\(annotation.id)",
            keepsPresenterViewport: true
        ) {
            ChatAnnotationSheet(annotation: annotation, editing: .init(onSave: onSave, onDelete: onRemove))
        }
    }
}

struct ChatSentAnnotationChip: View, Equatable {
    let annotation: ChatAnnotation
    @State private var showsDetail = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.annotation == rhs.annotation }

    var body: some View {
        let title = ChatAnnotationPresentation.title(for: annotation)
        ChatCompactPillSurface(
            tone: ChatAnnotationPresentation.tone,
            material: .glass,
            interactive: true,
            accentOverride: ChatAnnotationPresentation.accent
        ) {
            ChatCompactPillLabel(
                icon: ChatAnnotationPresentation.icon,
                title: title,
                detail: ChatAnnotationPresentation.kindTitle,
                tone: ChatAnnotationPresentation.tone,
                iconSize: ChatCompactPillLayoutPolicy.toolIconSize,
                titleWeight: .bold
            )
        }
        .chatCompactPillInteraction(
            accessibilityLabel: "Show annotation, \(title)",
            accessibilityValue: ChatAnnotationPresentation.kindTitle
        ) {
            showsDetail = true
        }
        .tronManagedSheet(isPresented: $showsDetail, instance: annotation.id, identity: "chat.sent-annotation") {
            ChatAnnotationSheet(annotation: annotation, editing: nil)
        }
    }
}

struct ChatUserPromptContent: View {
    let text: String

    var body: some View {
        let parsed = ChatAnnotationEnvelope.parse(text)
        let body = parsed?.body ?? text
        VStack(alignment: .trailing, spacing: 4) {
            if let parsed {
                ChatSentAnnotationChips(annotations: parsed.annotations)
            }
            if !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                PromptTextPreview(text: body)
                    .padding(.horizontal, ChatPromptContainerStyle.horizontalPadding)
                    .padding(.top, ChatPromptContainerStyle.topPadding)
                    .padding(.bottom, ChatPromptContainerStyle.userPromptBottomPadding)
                    .modifier(UserPromptGlassModifier())
                    .modifier(ChatMessageCopyMenu(text: body))
            }
        }
    }
}

struct ChatSentAnnotationChips: View {
    let annotations: [ChatAnnotation]

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            ForEach(annotations) { ChatSentAnnotationChip(annotation: $0) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Annotations")
    }
}

struct ChatAnnotationSheet: View {
    struct Editing {
        let onSave: (String) -> Void
        let onDelete: () -> Void
    }

    let annotation: ChatAnnotation
    let editing: Editing?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.chatAnnotationPresenter) private var presenter
    @PresentationState private var comment: String

    init(annotation: ChatAnnotation, editing: Editing?) {
        self.annotation = annotation
        self.editing = editing
        _comment = PresentationState(wrappedValue: annotation.comment)
    }

    private var accent: Color { ChatAnnotationPresentation.accent }

    var body: some View {
        NavigationStack {
            ScrollView(.vertical, showsIndicators: true) {
                TronSettingsSections(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        sectionHeader("Comment")
                        if editing != nil {
                            TextField("Add a comment", text: $comment, axis: .vertical)
                                .font(TronTypography.body)
                                .foregroundStyle(Color.tronPrimary)
                                .accessibilityLabel("Annotation comment")
                        } else {
                            Text(annotation.comment.isEmpty ? "No comment" : annotation.comment)
                                .font(TronTypography.body)
                                .foregroundStyle(annotation.comment.isEmpty ? Color.tronTextMuted : Color.tronPrimary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("chat.annotation.comment")
                        }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        sectionHeader("Quote")
                        ChatQuoteBlock(rule: accent) {
                            Text(annotation.quote)
                                .font(TronTypography.body)
                                .foregroundStyle(Color.tronPrimary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("chat.annotation.quote")
                        .modifier(ChatAnnotationQuoteReveal(enabled: presenter != nil && annotation.anchor != nil) {
                            presenter?.reveal(annotation)
                        })
                    }
                    .modifier(TronSheetLastSurfaceClearance(radius: 0))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .tronSheetEndsWithText()
                .tronSheetContentInsets()
            }
            .scrollDismissesKeyboard(.interactively)
            .tronScrollEdgeChrome()
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let editing {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(role: .destructive) {
                            editing.onDelete()
                            dismiss()
                        } label: {
                            Image(systemName: "trash")
                                .font(TronTypography.buttonSM)
                                .tronToolbarAction(role: .destructive)
                        }
                        .accessibilityLabel("Delete annotation")
                    }
                }
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: ChatAnnotationPresentation.kindTitle, accent: accent)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        editing?.onSave(comment.trimmingCharacters(in: .whitespacesAndNewlines))
                        dismiss()
                    } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: accent)
                    }
                    .accessibilityLabel(editing == nil ? "Done" : "Save annotation")
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { presenter?.sheetTop = $0 }
        .onDisappear { presenter?.sheetTop = nil }
        .tronTopBlur(.sheet)
        .tint(accent)
        .tronSettingsVisualTheme(accent: accent)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .tronSectionHeading()
            .foregroundStyle(Color.tronPrimary)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct ChatAnnotationQuoteReveal: ViewModifier {
    let enabled: Bool
    let action: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            content
                .contentShape(Rectangle())
                .onTapGesture(perform: action)
                .accessibilityAddTraits(.isButton)
                .accessibilityHint("Shows the quote in the chat")
                .accessibilityAction { action() }
        } else {
            content
        }
    }
}

struct ChatAnnotationBubbleHost: View {
    let presenter: ChatAnnotationPresenter
    let composer: ChatComposerResponder
    let reduceMotion: Bool
    @State private var comment = ""
    @State private var selection: TextSelection?
    @State private var lineBreakComment: String?
    @State private var refocusAfterLineBreak = false
    @FocusState private var focused: Bool

    static let margin: CGFloat = 12
    private static var returnSaves: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    var body: some View {
        Group {
            if let request = presenter.pending {
                bubble(request)
                    .frame(maxWidth: 360)
                    .padding(.horizontal, Self.margin)
                    .padding(.bottom, 8)
                    .frame(maxWidth: .infinity)
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.94, anchor: .bottom).combined(with: .opacity))
                    .id(request.id)
            }
        }
        .animation(
            presenter.animatesBubbleTransition
                ? ChatMotion.composerSurfaceResize(reduceMotion: reduceMotion)
                : nil,
            value: presenter.pending?.id
        )
        .onChange(of: presenter.pending?.id) { _, id in
            comment = ""
            selection = nil
            refocusAfterLineBreak = false
            if id != nil { focused = true }
        }
    }

    private func bubble(_ request: ChatAnnotationRequest) -> some View {
        let accent = ChatAnnotationPresentation.accent
        return VStack(alignment: .leading, spacing: 8) {
            ChatQuoteBlock(rule: accent) {
                Text(request.quote)
                    .font(TronTypography.bodySM)
                    .foregroundStyle(Color.tronPrimary)
                    .lineLimit(2)
                    .truncationMode(.tail)
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("chat.annotation.bubble.quote")
            HStack(alignment: .bottom, spacing: 4) {
                commentField
                    .font(TronFont.body())
                    .foregroundStyle(Color.tronPrimary)
                    .lineLimit(1...4)
                    .focused($focused)
                    .submitLabel(.done)
                    .onKeyPress(.return, phases: .all) { press in
                        guard Self.returnSaves else { return .ignored }
                        guard press.phase == .down else { return .handled }
                        if press.modifiers.contains(.shift) {
                            insertLineBreak()
                        } else {
                            save(comment)
                        }
                        return .handled
                    }
                    .onChange(of: focused) { _, isFocused in
                        guard refocusAfterLineBreak else { return }
                        refocusAfterLineBreak = false
                        if !isFocused { focused = true }
                    }
                    .onChange(of: comment) { old, new in
                        guard Self.returnSaves else { return }
                        defer { lineBreakComment = nil }
                        if new != lineBreakComment { refocusAfterLineBreak = false }
                        guard new != lineBreakComment, TronTextEntry.isTypedReturn(from: old, to: new),
                              !ChatTextInputFocus.isDictating else { return }
                        comment = old
                        save(old)
                    }
                    .padding(.vertical, 8)
                    .accessibilityLabel("Annotation comment")
                Button { presenter.cancel() } label: {
                    Image(systemName: "xmark")
                        .font(TronTypography.sans(size: ComposerControlMetrics.symbolSize, weight: .semibold))
                        .foregroundStyle(Color.tronAccent)
                        .frame(width: 32, height: 32)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Cancel annotation")
                Button { save(comment) } label: {
                    Image(systemName: "checkmark")
                        .font(TronTypography.sans(size: ComposerControlMetrics.symbolSize, weight: .semibold))
                        .foregroundStyle(accent)
                        .frame(width: 32, height: 32)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Save annotation")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 6)
        .glassEffect(
            .regular.interactive(),
            in: RoundedRectangle(cornerRadius: 22, style: .continuous)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.annotation.bubble")
    }

    @ViewBuilder private var commentField: some View {
        if Self.returnSaves {
            TextField("Add a comment", text: $comment, selection: $selection, axis: .vertical)
        } else {
            TextField("Add a comment", text: $comment, axis: .vertical)
        }
    }

    private func insertLineBreak() {
        let range: Range<String.Index> = switch selection?.indices {
        case .selection(let range)? where range.upperBound <= comment.endIndex: range
        default: comment.endIndex..<comment.endIndex
        }
        let offset = comment.distance(from: comment.startIndex, to: range.lowerBound)
        comment.replaceSubrange(range, with: "\n")
        lineBreakComment = comment
        selection = TextSelection(insertionPoint: comment.index(comment.startIndex, offsetBy: offset + 1))
        refocusAfterLineBreak = true
    }

    private func save(_ comment: String) {
        _ = composer.becomeFirstResponder()
        presenter.save(comment: comment)
    }
}

@MainActor
enum ChatTextInputFocus {
    fileprivate static weak var reported: UIResponder?

    static var firstResponder: UIResponder? {
        reported = nil
        UIApplication.shared.sendAction(#selector(UIResponder.tronReportFirstResponder), to: nil, from: nil, for: nil)
        defer { reported = nil }
        return reported
    }

    static var isDictating: Bool {
        firstResponder?.textInputMode?.primaryLanguage == "dictation"
    }

    static func keyboardIsOwned(byAnotherThan view: UIView) -> Bool {
        guard let responder = firstResponder, responder !== view else { return false }
        if let textView = responder as? UITextView { return textView.isEditable }
        if let field = responder as? UITextField { return field.isEnabled }
        return false
    }
}

private extension UIResponder {
    @objc func tronReportFirstResponder() { ChatTextInputFocus.reported = self }
}

struct ChatAnnotationScrollBridge: UIViewRepresentable {
    let presenter: ChatAnnotationPresenter

    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {
        view.presenter = presenter
        view.reconcile()
    }

    static func dismantleUIView(_ view: Probe, coordinator: ()) {
        view.detach()
    }

    final class Probe: UIView {
        weak var presenter: ChatAnnotationPresenter?
        private weak var attachedScrollView: UIScrollView?
        private var contentSizeObservation: NSKeyValueObservation?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            reconcile()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            reconcile()
        }

        func reconcile() {
            guard window != nil else { detach(); return }
            var ancestor = superview
            while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
            guard let scroll = ancestor as? UIScrollView else { detach(); return }
            guard attachedScrollView !== scroll else { return }
            detach()
            attachedScrollView = scroll
            contentSizeObservation = scroll.observe(\.contentSize, options: [.old, .new]) { [weak self] scrollView, change in
                guard let oldHeight = change.oldValue?.height,
                      let newHeight = change.newValue?.height,
                      abs(newHeight - oldHeight) > 0.5,
                      Thread.isMainThread else { return }
                MainActor.assumeIsolated {
                    self?.presenter?.scrollViewContentSizeChanged(
                        scrollView,
                        oldHeight: oldHeight,
                        newHeight: newHeight
                    )
                }
            }
            presenter?.attachScrollView(scroll)
        }

        func detach() {
            contentSizeObservation?.invalidate()
            contentSizeObservation = nil
            if let attachedScrollView {
                presenter?.detachScrollView(attachedScrollView)
            }
            attachedScrollView = nil
        }
    }
}
