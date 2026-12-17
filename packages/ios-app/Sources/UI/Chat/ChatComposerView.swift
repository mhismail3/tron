import SwiftUI
import TronMobileCore
#if HOSTED_TEST
import UIKit
#endif

struct ChatComposerView: View {
    let sessionFacts: ChatVisibleSessionFacts?
    let extensionRetainedContent: ExtensionRetainedContent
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
    let contextProgress: SessionContextProgressPresentation
    let contextOpensManageHome: Bool
    let trailingMode: ComposerTrailingMode?
    let isSending: Bool
    let submissionPending: Bool
    let hasActiveUploads: Bool
    let isTranscriptReady: Bool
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
    let onRemoveAttachment: (String) -> Void
    let onRemoveResource: (ComposerResourceEntry) -> Void
    let onUpdateAnnotation: (String, String) -> Void
    let onRemoveAnnotation: (String) -> Void
    let onSelectResource: (ComposerResourceEntry) -> Void
    let onDismissResourcePicker: () -> Void
    let onShowContext: () -> Void
    let onSend: (String?) -> Void
    let onAbort: () -> Void
    let onSelectAttachmentDestination: @MainActor @Sendable (ChatAttachmentDestination) -> Void
    let onPasteImages: @MainActor ([NSItemProvider]) -> Void
    let onCatchUp: () -> Void
    let onComposerHeight: (CGFloat) -> Void
    let onComposerHeightSettled: (CGFloat) -> Void
    @State private var revealsCaret = false

    var body: some View {
        let showsActivity = !extensionRetainedContent.isEmpty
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
                        if showsActivity {
                            UnifiedActivityButton(
                                contentCount: extensionRetainedContent.entries.count,
                                glassNamespace: glassNamespace,
                                onTap: onActivityTap
                            )
                            .id("chat-unified-activity")
                        }
                        inputBar
                        if showsCatchUp { catchUpButton }
                    }
                }
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: showsCatchUp)
                .animation(ChatMotion.composerStructuralResize(reduceMotion: reduceMotion), value: showsActivity)
                .padding(.horizontal, 16)
                .padding(.bottom, isCompact ? max(8 - TronSheetStage.bottomSafeArea, -12) : 8)
                .animation(ChatMotion.composerMorph(reduceMotion: reduceMotion), value: isCompact)
            }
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
        .task(id: revealsCaret) {
            guard revealsCaret else { return }
            try? await Task.sleep(for: .seconds(ChatMotion.composerMorphDuration * 0.85))
            revealsCaret = false
        }
        .background(alignment: .bottom) {
            ChatBottomActivityBlur(isActive: showsAmbientWorkingBlur)
                .offset(y: ChatBottomActivityBlurLayout.translation)
                .ignoresSafeArea(edges: .bottom)
        }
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
        HStack(alignment: .bottom, spacing: 4) {
            attachmentButton
            ZStack(alignment: .leading) {
                if text.isEmpty && !isFocused && !isCompact {
                    ComposerPlaceholder()
                        .opacity(isTranscriptReady ? 1 : 0.38)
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
                if isCompact { writeButton }
            }
            .frame(width: isCompact ? ComposerControlMetrics.hitTarget : nil)
            .frame(minHeight: 40)

            SessionContextProgressButton(presentation: contextProgress, opensManageHome: contextOpensManageHome, onTap: onShowContext)

            if let trailingMode {
                ComposerTrailingButton(
                    mode: trailingMode,
                    isDisabled: isSendDisabled,
                    isSending: isSending,
                    submissionPending: submissionPending,
                    offersQueueChoices: sessionFacts?.acceptsQueuedPrompts == true && !submissionPending,
                    onSend: onSend,
                    onAbort: onAbort
                )
                .transition(
                    reduceMotion
                        ? .opacity
                        : .scale(scale: 0.78, anchor: .center).combined(with: .opacity)
                )
            }
        }
        .animation(
            ChatMotion.composerStructuralResize(reduceMotion: reduceMotion),
            value: trailingMode
        )
        .frame(maxWidth: isCompact ? nil : .infinity, minHeight: 40)
        .padding(.horizontal, 4)
        .glassEffect(
            .regular.interactive(),
            in: RoundedRectangle(cornerRadius: 22, style: .continuous)
        )
        .glassEffectID("chat-composer", in: glassNamespace)
        .buttonStyle(.plain)
    }

    private var isCompact: Bool {
        !isFocused && text.isEmpty && pendingAttachments.isEmpty && selectedResources.isEmpty
            && annotations.isEmpty && resourcePicker == nil
    }

    private var writeButton: some View {
        Button {
            revealsCaret = !reduceMotion
            _ = responder.becomeFirstResponder()
        } label: {
            Image(systemName: "bubble")
                .font(TronTypography.sans(size: ComposerControlMetrics.symbolSize, weight: .semibold))
                .foregroundStyle(Color.tronAccent)
                .frame(width: ComposerControlMetrics.hitTarget, height: ComposerControlMetrics.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(ComposerTrailingButtonPressStyle())
        .transition(reduceMotion ? .opacity : .scale(scale: 0.6).combined(with: .opacity))
        .accessibilityIdentifier("chat-composer-write")
        .accessibilityLabel("Write a message")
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
        .glassEffectTransition(.matchedGeometry)
        .transition(
            reduceMotion
                ? .opacity
                : .move(edge: .leading)
                    .combined(with: .scale(scale: 0.82, anchor: .leading))
                    .combined(with: .opacity)
        )
        .accessibilityLabel("Catch up")
        .accessibilityHint("Returns to the latest response and follows new messages")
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
