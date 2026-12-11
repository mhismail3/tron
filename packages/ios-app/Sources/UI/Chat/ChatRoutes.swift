import PhotosUI
import SwiftUI
import TronMobileCore
import UniformTypeIdentifiers

struct ChatForkNavigationOwner {
    private var pendingRoute: AppModel.SessionNavigationRoute?

    mutating func stage(_ route: AppModel.SessionNavigationRoute) {
        pendingRoute = route
    }

    mutating func consume() -> AppModel.SessionNavigationRoute? {
        defer { pendingRoute = nil }
        return pendingRoute
    }

    mutating func cancel() { pendingRoute = nil }
}

struct ChatRoutes: ViewModifier {
    let sessionID: String
    let initialHistoryEntryID: String?
    let onForkCreated: (AppModel.SessionNavigationRoute) -> Void
    var onOpenFromHomeSheet: ((AppModel.SessionNavigationRoute, HomeSheetRoute) -> Void)? = nil
    @Binding var showContext: Bool
    @Binding var showSettings: Bool
    @Binding var queuedMessageEditor: QueuedMessageEditorRoute?
    let queueCommit: QueuedMessageManagementCommit?
    let mutatingQueuedMessageIDs: Set<String>
    let onUpdateQueuedMessage: (
        QueuedMessageManagementCommit,
        String,
        String,
        QueuedMessageStateBehavior
    ) -> Void
    let onRemoveQueuedMessage: (QueuedMessageManagementCommit, String) -> Void
    @Binding var cameraPresented: Bool
    @Binding var photosPresented: Bool
    @Binding var photos: [PhotosPickerItem]
    let onCameraImage: (UIImage) -> Void
    @Binding var activityPresented: Bool
    let extensionContent: ExtensionRetainedContent
    let omittedExtensionContentCount: Int
    let processActivities: [SessionProcessActivity]
    let processDurationAnchors: [String: ToolDurationSampleAnchor]
    @Binding var interaction: ExtensionInteraction?
    let onInteractionClosed: (ExtensionInteraction) -> Void
    @Binding var filesPresented: Bool
    let onFileImport: (Result<[URL], Error>) -> Void
    @Binding var editorRequest: ComposerEditorRequest?
    @Binding var displaySheet: DisplayRoute?
    let onUseEditorRequest: (ComposerEditorRequest) -> Void
    let onKeepEditorRequest: (ComposerEditorRequest) -> Void
    @Binding var homeSheet: HomeSheetRoute?
    @Environment(AppModel.self) private var model
    @State private var forkNavigation = ChatForkNavigationOwner()
    @State private var stagedReturnSheet: HomeSheetRoute?

    func body(content: Content) -> some View {
        content
            .tronManagedSheet(item: $homeSheet, identity: { $0.id }, dependencies: { _ in [] }, onDismiss: completeStagedNavigationAfterDismissal) { route in
                HomeSheet(destination: route.destination, profileID: route.profileID, sessionID: route.sessionID,
                          onOpenSession: { openedSessionID in
                              guard let staged = try? model.navigationRouteForHomeSession(
                                  profileID: route.profileID, sessionID: openedSessionID) else { return }
                              forkNavigation.stage(staged)
                              stagedReturnSheet = route
                              homeSheet = nil
                          })
            }
            .tronManagedSheet(
                isPresented: $showContext,
                identity: "chat.\(sessionID).context",
                onDismiss: completeStagedNavigationAfterDismissal
            ) {
                SessionContextSheet(sessionID: sessionID, initialHistoryEntryID: initialHistoryEntryID) { route in
                    forkNavigation.stage(route)
                    showContext = false
                }
            }
            .tronManagedSheet(
                isPresented: $showSettings,
                identity: "chat.\(sessionID).settings",
                dependencies: []
            ) {
                SettingsView(
                    onImported: { route in
                        showSettings = false
                        onForkCreated(route)
                    }
                )
            }
            .tronManagedSheet(
                item: $queuedMessageEditor,
                identity: { "chat.\(sessionID).queue.\($0.id)" },
                dependencies: { [.queuedMessage(sessionID: sessionID, messageID: $0.id)] }
            ) { route in
                if let commit = queueCommit,
                   let message = commit.items.first(where: { $0.id == route.id }) {
                    QueuedMessageEditorSheet(
                        message: message,
                        isSaving: mutatingQueuedMessageIDs.contains(message.id),
                        onSave: { text, behavior in
                            onUpdateQueuedMessage(commit, message.id, text, behavior)
                        },
                        onDelete: { onRemoveQueuedMessage(commit, message.id) }
                    )
                } else {
                    QueueEditingUnavailableSheet()
                }
            }
            .tronManagedSheet(
                isPresented: $cameraPresented,
                identity: "chat.\(sessionID).camera"
            ) {
                CameraCaptureSheet(onImageCaptured: onCameraImage)
            }
            .photosPicker(
                isPresented: $photosPresented,
                selection: $photos,
                maxSelectionCount: ChatAttachmentImportPolicy.maximumPhotoSelection,
                matching: .images
            )
            .tronManagedSystemPresentation(
                isPresented: $photosPresented,
                identity: "chat.\(sessionID).photos"
            )
            .tronManagedSheet(
                isPresented: $activityPresented,
                identity: "chat.\(sessionID).activity"
            ) {
                SessionActivitySheet(
                    sessionID: sessionID,
                    extensionContent: extensionContent,
                    omittedExtensionContentCount: omittedExtensionContentCount,
                    processActivities: processActivities,
                    processDurationAnchors: processDurationAnchors
                )
            }
            .tronManagedSheet(
                item: $interaction,
                identity: { ExtensionInteractionPresentationIdentity.value(sessionID: sessionID, interaction: $0) },
                presentationHaptic: nil
            ) { value in
                if value.method == .form {
                    ExtensionFormSheet(
                        sessionID: sessionID,
                        interaction: value,
                        onResolved: { onInteractionClosed(value) },
                        onLocallyClosed: { onInteractionClosed(value) }
                    )
                } else {
                    ExtensionInteractionSheet(
                        sessionID: sessionID,
                        interaction: value,
                        onResolved: { onInteractionClosed(value) },
                        onLocallyClosed: { onInteractionClosed(value) }
                    )
                }
            }
            .fileImporter(
                isPresented: $filesPresented,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true,
                onCompletion: onFileImport
            )
            .tronManagedSystemPresentation(
                isPresented: $filesPresented,
                identity: "chat.\(sessionID).files"
            )
            .tronManagedSheet(
                item: $displaySheet,
                identity: { $0.sheetPresentationID }
            ) { route in
                DisplaySheet(route: route)
            }
            .tronManagedSheet(
                item: $editorRequest,
                identity: { "chat.\(sessionID).editor.\($0.id)" },
                presentationHaptic: nil
            ) { request in
                TronConfirmationSheet(
                    title: ComposerEditorRequestPolicy.confirmationTitle,
                    message: ComposerEditorRequestPolicy.confirmationMessage,
                    confirmTitle: ComposerEditorRequestPolicy.useActionTitle,
                    secondaryTitle: ComposerEditorRequestPolicy.keepActionTitle,
                    icon: "square.and.pencil",
                    onConfirm: { onUseEditorRequest(request) },
                    onSecondary: { onKeepEditorRequest(request) }
                )
            }
    }

    private func completeStagedNavigationAfterDismissal() {
        let returnSheet = stagedReturnSheet
        stagedReturnSheet = nil
        guard let route = forkNavigation.consume(),
              model.ownsNavigationRoute(route) else { return }
        if let returnSheet, let onOpenFromHomeSheet { onOpenFromHomeSheet(route, returnSheet) } else { onForkCreated(route) }
    }
}

private struct QueueEditingUnavailableSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TronPlaceholderState(
                title: "Queue Editing Unavailable",
                detail: "Queue management is no longer available for this Gateway commit.",
                icon: "exclamationmark.triangle.fill",
                accent: .tronAmber
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .tronTopBlurSurface()
            .accessibilityElement(children: .combine)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar, .bottomBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    TronSheetTitle(title: "Queued Message", accent: .tronAmber)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "checkmark")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction(accent: .tronAmber)
                    }
                    .accessibilityLabel("Done")
                }
            }
        }
        .tronTopBlur(.sheet)
        .tronPresentation()
    }
}
