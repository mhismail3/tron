import SwiftUI
import TronMobileCore
import UIKit

struct ChatComposerView: View {
    let sessionFacts: ChatVisibleSessionFacts?
    let extensionRetainedContent: ExtensionRetainedContent
    let runningChildTasks: Int
    let pendingAttachments: [PendingAttachment]
    let selectedResources: [ComposerResourceEntry]
    let annotations: [ChatAnnotation]
    let resourcePicker: ComposerResourcePickerSource?
    let resourceResults: [ComposerResourceEntry]
    let submissionTransitionID: Int?
    let submissionAnimation: Animation?
    let reduceMotion: Bool
    let showsCatchUp: Bool
    let showsAmbientWorkingBlur: Bool
    let keyboardVisible: Bool
    @Binding var text: String
    let textRevision: Binding<ComposerTextAuthority>
    @Binding var isFocused: Bool
    @Binding var selection: NSRange
    let responder: ChatComposerResponder
    let isEditable: Bool
    let keyboardAppearance: UIKeyboardAppearance
    let trailingMode: ComposerTrailingMode?
    let isSending: Bool
    let submissionPending: Bool
    let hasActiveUploads: Bool
    let openingPhase: ChatOpenPresentationPhase
    let isCommandReady: Bool
    let attachmentMenuState: ChatAttachmentMenuState
    let attachmentActionsEnabled: Bool
    let resourcePickerAvailable: Bool
    let showsCommandPicker: Bool
    let showsResourceScopeBadges: Bool
    let commandPickerAvailable: Bool
    let promptPickerAvailable: Bool
    let glassNamespace: Namespace.ID

    let onActivityTap: () -> Void
    let onChildTasksTap: () -> Void
    let onRemoveAttachment: (String) -> Void
    let onRemoveResource: (ComposerResourceEntry) -> Void
    let onUpdateAnnotation: (String, String) -> Void
    let onRemoveAnnotation: (String) -> Void
    let onSelectResource: (ComposerResourceEntry) -> Void
    let onDismissResourcePicker: () -> Void
    let onSend: (String?) -> Void
    let onAbort: () -> Void
    let onSelectAttachmentDestination: @MainActor @Sendable (ChatAttachmentDestination) -> Void
    let onPasteImages: @MainActor ([NSItemProvider]) -> Void
    let onCatchUp: () -> Void
    let onComposerHeight: (CGFloat) -> Void
    let onComposerHeightSettled: (CGFloat) -> Void
    @Environment(\.tronVerticalToolbar) private var verticalToolbar
    @State private var revealsCaret = false
    @State private var appeared = false
    @State private var entered = false

    private var shouldEnter: Bool {
        switch openingPhase {
        case .ready, .waitingForConnection, .failed: true
        default: !isCompact
        }
    }

    private var sideWrite: Bool { verticalToolbar && isCompact && trailingMode == nil }

    private var entering: Bool { isCompact && !entered }

    private var entryOffset: CGFloat {
        entering && !reduceMotion
            ? TronSheetStage.bottomSafeArea + bottomMargin + TronFloatingActionMetrics.chatSize
            : 0
    }

    var body: some View {
        let showsActivity = !extensionRetainedContent.isEmpty
        let side = isCompact ? TronFloatingActionMetrics.chatSize : ComposerControlMetrics.hitTarget
        ChatComposerStructuralHost(
            accessoryIdentity: ChatComposerAccessoryLayoutIdentity(
                attachmentIDs: pendingAttachments.map(\.id),
                selectedResourceIDs: selectedResources.map(\.id),
                annotationIDs: annotations.map(\.id),
                resourcePickerKind: resourcePicker?.kind,
                resourceResultIDs: resourceResults.map(\.id),
                isCompact: isCompact
            ),
            submissionTransitionID: submissionTransitionID,
            submissionAnimation: submissionAnimation,
            reduceMotion: reduceMotion,
            onHeightChange: onComposerHeight,
            onHeightSettled: onComposerHeightSettled
        ) {
            VStack(spacing: 0) {
                attachmentStrip
                selectedResourceStrip
                resourcePickerView
                GlassEffectContainer(spacing: 8) {
                    HStack(alignment: .bottom, spacing: 8) {
                        if runningChildTasks > 0 {
                            RunningChildTasksButton(
                                count: runningChildTasks,
                                side: side,
                                glassNamespace: glassNamespace,
                                onTap: onChildTasksTap
                            )
                            .id("chat-running-child-tasks")
                            .offset(y: entryOffset)
                            .opacity(entering && reduceMotion ? 0 : 1)
                        }
                        if showsActivity {
                            UnifiedActivityButton(
                                contentCount: extensionRetainedContent.entries.count,
                                side: side,
                                glassNamespace: glassNamespace,
                                onTap: onActivityTap
                            )
                            .id("chat-unified-activity")
                            .offset(y: entryOffset)
                            .opacity(entering && reduceMotion ? 0 : 1)
                        }
                        if isCompact {
                            Spacer(minLength: 0)
                            if showsCatchUp { catchUpButton.frame(height: TronFloatingActionMetrics.chatSize) }
                        }
                        inputBar
                            .frame(width: sideWrite ? 0 : nil)
                            .offset(y: entryOffset)
                            .opacity(sideWrite || entering && reduceMotion ? 0 : 1)
                        if showsCatchUp && !isCompact { catchUpButton }
                    }
                }
                .overlay(alignment: .bottomLeading) {
                    if runningChildTasks > 1 {
                        Text(runningChildTasks.formatted())
                            .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(Color(uiColor: .systemBackground))
                            .padding(.horizontal, 5)
                            .frame(minWidth: 21, minHeight: 21)
                            .fixedSize()
                            .background(Capsule().fill(Color.tronAccent))
                            .frame(width: side, height: side, alignment: .topTrailing)
                            .offset(x: 4, y: entryOffset - 3)
                            .opacity(entering && reduceMotion ? 0 : 1)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: showsCatchUp)
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: showsActivity)
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: runningChildTasks)
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: trailingMode)
                .padding(.horizontal, isCompact ? TronFloatingActionMetrics.sideMargin : 16)
                .padding(.bottom, bottomMargin)
                .animation(ChatMotion.composerMorph(reduceMotion: reduceMotion), value: isCompact)
            }
            .frame(maxWidth: ChatTranscriptLayoutConstants.columnWidth)
            .frame(maxWidth: .infinity)
            .animation(
                submissionTransitionID == nil
                    ? ChatMotion.attachmentArrive(reduceMotion: reduceMotion)
                    : nil,
                value: pendingAttachments.map(\.id)
            )
            .animation(
                submissionTransitionID == nil
                    ? ChatMotion.composerSurfaceResize(reduceMotion: reduceMotion)
                    : nil,
                value: selectedResources.map(\.id)
            )
            .animation(
                submissionTransitionID == nil
                    ? ChatMotion.composerSurfaceResize(reduceMotion: reduceMotion)
                    : nil,
                value: annotations.map(\.id)
            )
            .animation(
                submissionTransitionID == nil
                    ? ChatMotion.composerSurfaceResize(reduceMotion: reduceMotion)
                    : nil,
                value: resourcePicker?.kind
            )
        }
        .toolbar {
            if #available(iOS 27.1, *), sideWrite && entered {
                ToolbarItem(placement: .bottomBar) { chatButton }
                    .axisBehavior(.verticalPreferred)
            }
        }
        .background {
            if !appeared { ComposerAppearance(appeared: $appeared) }
        }
        .onChange(of: appeared && shouldEnter) { _, ready in
            guard ready, !entered else { return }
            withAnimation(reduceMotion ? .easeOut(duration: 0.18) : .spring(duration: 0.45, bounce: 0.28)) {
                entered = true
            }
        }
        .task(id: revealsCaret) {
            try? await Task.sleep(for: .seconds(ChatMotion.composerMorphDuration * 0.85))
            revealsCaret = false
        }
        .background(alignment: .bottom) {
            ChatBottomActivityBlur(isActive: showsAmbientWorkingBlur)
                .offset(y: ChatBottomActivityBlurLayout.translation)
                .ignoresSafeArea(edges: .bottom)
        }
        .frame(height: isCompact && !keyboardVisible ? ChatTranscriptLayoutConstants.compactReservedHeight : nil, alignment: .bottom)
        .animation(ChatMotion.composerMorph(reduceMotion: reduceMotion), value: isCompact)
    }

    private var bottomMargin: CGFloat {
        isCompact && !keyboardVisible ? TronFloatingActionMetrics.chatBottomMargin : TronFloatingActionMetrics.bottomMargin
    }

    private var attachmentStrip: some View {
        ChatPendingAttachmentStrip(
            attachments: pendingAttachments,
            reduceMotion: reduceMotion,
            submissionTransitionActive: submissionTransitionID != nil,
            onRemove: onRemoveAttachment
        )
    }

    @ViewBuilder
    private var selectedResourceStrip: some View {
        if !selectedResources.isEmpty || !annotations.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(selectedResources) { resource in
                        ComposerResourceChip(
                            sessionID: sessionFacts?.sessionID,
                            resource: resource,
                            onRemove: { onRemoveResource(resource) }
                        )
                        .transition(ChatContentTransitionPolicy.composerSurfaceTransition(
                            reduceMotion: reduceMotion
                        ))
                    }
                    ForEach(annotations) { annotation in
                        ComposerAnnotationChip(
                            annotation: annotation,
                            onSave: { onUpdateAnnotation(annotation.id, $0) },
                            onRemove: { onRemoveAnnotation(annotation.id) }
                        )
                        .transition(ChatContentTransitionPolicy.composerSurfaceTransition(
                            reduceMotion: reduceMotion
                        ))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
                .chatSecondaryScrollContent()
            }
            .scrollClipDisabled()
            .transition(ChatContentTransitionPolicy.composerSurfaceTransition(
                reduceMotion: reduceMotion
            ))
            .padding(.bottom, 10)
        }
    }

    @ViewBuilder
    private var resourcePickerView: some View {
        if let resourcePicker {
            ComposerResourcePicker(
                sessionID: sessionFacts?.sessionID,
                source: resourcePicker,
                entries: resourceResults,
                keyboardVisible: keyboardVisible,
                showsScopeBadges: showsResourceScopeBadges,
                onSelect: onSelectResource,
                onDismiss: onDismissResourcePicker
            )
            .padding(.horizontal, 16)
            .transition(ChatContentTransitionPolicy.composerSurfaceTransition(
                reduceMotion: reduceMotion
            ))
            .padding(.bottom, 10)
        }
    }

    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: isCompact ? 0 : 4) {
            if !isCompact { attachmentButton }
            if isCompact, let trailingMode { trailingButton(trailingMode) }
            ZStack(alignment: .leading) {
                if text.isEmpty && !isFocused && !isCompact {
                    ComposerPlaceholder()
                        .opacity(openingPhase == .ready ? 1 : 0.38)
                        .padding(.leading, 2)
                        .padding(.vertical, 10)
                        .transition(.opacity)
                        .accessibilityHidden(true)
                }
                MultilineComposerTextView(
                    text: $text,
                    isFocused: $isFocused,
                    authoritativeTextRevision: textRevision,
                    selection: $selection,
                    responder: responder,
                    isEditable: isEditable,
                    keyboardAppearance: keyboardAppearance,
                    maximumLines: ComposerResourcePanelPolicy.editorLines(
                        panelPresented: resourcePicker != nil,
                        keyboardVisible: keyboardVisible
                    ),
                    showsCaret: !revealsCaret,
                    onPasteImages: attachmentActionsEnabled ? onPasteImages : nil,
                    onReturn: UIDevice.current.userInterfaceIdiom == .pad ? sendFromReturn : nil
                )
                .padding(.horizontal, 2)
                .padding(.vertical, 10)
                .allowsHitTesting(!isCompact)
                .accessibilityHidden(isCompact)
                if isCompact && !sideWrite { chatButton }
            }
            .frame(
                width: isCompact ? TronFloatingActionMetrics.chatSize : nil,
                height: isCompact ? TronFloatingActionMetrics.chatSize : nil
            )
            .frame(minHeight: 40)

            if !isCompact, let trailingMode { trailingButton(trailingMode) }
        }
        .frame(maxWidth: isCompact ? nil : .infinity, minHeight: 40)
        .padding(.horizontal, isCompact ? 0 : 4)
        .glassEffect(
            sideWrite ? .identity : .regular.interactive(),
            in: RoundedRectangle(
                cornerRadius: isCompact ? TronFloatingActionMetrics.chatSize / 2 : 22,
                style: .continuous
            )
        )
        .glassEffectID("chat-composer", in: glassNamespace)
        .buttonStyle(.plain)
    }

    private var isCompact: Bool {
        !isFocused && text.isEmpty && pendingAttachments.isEmpty && selectedResources.isEmpty
            && annotations.isEmpty && resourcePicker == nil
    }

    private var chatButton: some View {
        ZStack {
            Image(systemName: "bubble")
                .font(TronTypography.sans(size: TronFloatingActionMetrics.chatSymbolSize, weight: .semibold))
                .foregroundStyle(Color.tronAccent)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            ComposerChatButton(
                menuEnabled: attachmentActionsEnabled,
                menu: {
                    ChatAttachmentMenu.make(
                        showsSkills: resourcePickerAvailable,
                        promptsAvailable: promptPickerAvailable,
                        showsCommands: showsCommandPicker,
                        commandsAvailable: commandPickerAvailable,
                        onSelect: onSelectAttachmentDestination
                    )
                },
                onTap: {
                    revealsCaret = !reduceMotion
                    _ = responder.becomeFirstResponder()
                }
            )
        }
        .frame(width: TronFloatingActionMetrics.chatSize, height: TronFloatingActionMetrics.chatSize)
        .accessibilityElement(children: .contain)
        .transition(reduceMotion ? .opacity : .scale(scale: 0.6).combined(with: .opacity))
    }

    private func trailingButton(_ mode: ComposerTrailingMode) -> some View {
        ComposerTrailingButton(
            mode: mode,
            isDisabled: isSendDisabled,
            isSending: isSending,
            submissionPending: submissionPending,
            offersQueueChoices: sessionFacts?.acceptsQueuedPrompts == true && !submissionPending,
            side: isCompact ? TronFloatingActionMetrics.chatSize : ComposerControlMetrics.hitTarget,
            onSend: onSend,
            onAbort: onAbort
        )
        .matchedGeometryEffect(id: "composer-trailing", in: glassNamespace)
        .transition(reduceMotion ? .opacity : .scale(scale: 0.78, anchor: .center).combined(with: .opacity))
    }

    private var isSendDisabled: Bool {
        isSending || submissionPending || hasActiveUploads || !isCommandReady
    }

    private func sendFromReturn() {
        guard trailingMode == .send, !isSendDisabled else { return }
        onSend(nil)
    }

    private var attachmentButton: some View {
        ZStack {
            Image(systemName: "plus")
                .font(TronTypography.sans(
                    size: ComposerControlMetrics.symbolSize,
                    weight: .semibold
                ))
                .foregroundStyle(attachmentActionsEnabled ? Color.tronAccent : Color.tronTextMuted)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            ComposerAttachmentMenuButton(
                isEnabled: attachmentActionsEnabled,
                showsSkills: resourcePickerAvailable,
                promptsAvailable: promptPickerAvailable,
                showsCommands: showsCommandPicker,
                commandsAvailable: commandPickerAvailable,
                onSelect: onSelectAttachmentDestination
            )
            .frame(width: ComposerControlMetrics.hitTarget, height: ComposerControlMetrics.hitTarget)
            .id(attachmentMenuState.identity)
            .disabled(!attachmentActionsEnabled)
            .accessibilityLabel("Add attachment")
        }
        .frame(width: ComposerControlMetrics.hitTarget, height: ComposerControlMetrics.hitTarget)
    }

    private var catchUpButton: some View {
        Button(action: onCatchUp) {
            Image(systemName: "arrow.down")
                .font(TronTypography.buttonSM)
                .foregroundStyle(Color.tronAccent)
                .frame(width: ComposerControlMetrics.hitTarget, height: ComposerControlMetrics.hitTarget)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(
            .regular.interactive(),
            in: .circle
        )
        .glassEffectID("chat-catch-up", in: glassNamespace)
        .glassEffectTransition(reduceMotion ? (isCompact ? .identity : .materialize) : .matchedGeometry)
        .matchedGeometryEffect(id: "composer-catch-up", in: glassNamespace)
        .transition(
            reduceMotion || isCompact
                ? .opacity
                : .move(edge: .leading)
                    .combined(with: .scale(scale: 0.82, anchor: .leading))
                    .combined(with: .opacity)
        )
        .accessibilityLabel("Catch up")
        .accessibilityHint("Returns to the latest response and follows new messages")
    }
}

private struct ComposerAppearance: UIViewControllerRepresentable {
    @Binding var appeared: Bool

    func makeUIViewController(context: Context) -> Controller { Controller() }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.appeared = $appeared
    }

    final class Controller: UIViewController {
        var appeared: Binding<Bool>?

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            appeared?.wrappedValue = true
        }
    }
}

private struct ComposerPlaceholder: View {
    @State private var line = DecorativeRandom.element(of: ComposerPlaceholder.lines) ?? "Ask anything"

    static let lines = [
        "Ask anything",
        "Begin",
        "Ask, and let it go",
        "The task is the way",
        "One thing at a time",
        "What is in your control?",
        "Start where you are",
        "Say it plainly",
        "What matters now?",
        "Less, but better",
        "Name the next step",
        "Begin with the end",
        "Patience. Then ask.",
        "The rest can wait",
        "Ask well",
        "What needs doing?",
        "Small steps, steady work",
        "Clear mind, clear ask",
        "Do the next right thing",
        "Here, now",
    ]

    var body: some View {
        Text(line)
            .font(TronTypography.input)
            .foregroundStyle(Color.inputPlaceholder)
            .lineLimit(1)
    }
}
