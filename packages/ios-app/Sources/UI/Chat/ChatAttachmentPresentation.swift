import SwiftUI
import UIKit

enum ChatAttachmentDestination: Hashable {
    case camera
    case photos
    case files
    case skills
    case prompts
    case commands

    var isComposerResource: Bool { self == .skills || self == .prompts || self == .commands }
}

enum ChatAttachmentImportPolicy {
    static let maximumPhotoSelection = ComposerAttachmentPolicy.maximumCount
    static let maximumFileSelection = ComposerAttachmentPolicy.maximumCount
    static let maximumFileBytes = ComposerAttachmentPolicy.maximumTotalBytes
}

struct ComposerAttachmentMenuButton: UIViewRepresentable {
    let isEnabled: Bool
    let showsSkills: Bool
    let promptsAvailable: Bool
    let showsCommands: Bool
    let commandsAvailable: Bool
    let onSelect: @MainActor (ChatAttachmentDestination) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .custom)
        button.backgroundColor = .clear
        button.showsMenuAsPrimaryAction = true
        button.isAccessibilityElement = true
        button.accessibilityLabel = "Add attachment"
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        context.coordinator.parent = self
        button.isEnabled = isEnabled
        button.menu = context.coordinator.makeMenu()
    }

    @MainActor
    final class Coordinator: NSObject {
        var parent: ComposerAttachmentMenuButton

        init(parent: ComposerAttachmentMenuButton) {
            self.parent = parent
        }

        func makeMenu() -> UIMenu {
            ChatAttachmentMenu.make(
                showsSkills: parent.showsSkills,
                promptsAvailable: parent.promptsAvailable,
                showsCommands: parent.showsCommands,
                commandsAvailable: parent.commandsAvailable,
                onSelect: { [weak self] in self?.parent.onSelect($0) }
            )
        }
    }
}

@MainActor
enum ChatAttachmentMenu {
    static func make(
        showsSkills: Bool,
        promptsAvailable: Bool,
        showsCommands: Bool,
        commandsAvailable: Bool,
        onSelect: @escaping @MainActor (ChatAttachmentDestination) -> Void
    ) -> UIMenu {
        func action(_ title: String, systemImage: String, destination: ChatAttachmentDestination) -> UIAction {
            let image = UIImage(systemName: systemImage)?.withTintColor(
                UIColor(Color.tronAccent),
                renderingMode: .alwaysOriginal
            )
            return UIAction(title: title, image: image) { _ in onSelect(destination) }
        }
        var children = [
            action("Take Photo", systemImage: "camera", destination: .camera),
            action("Select Photos", systemImage: "photo.on.rectangle", destination: .photos),
            action("Attach Files", systemImage: "folder", destination: .files),
        ]
        if showsSkills {
            children.append(action("Add Skills", systemImage: "sparkles", destination: .skills))
        }
        let prompts = action("Add Prompts", systemImage: "text.quote", destination: .prompts)
        if !promptsAvailable { prompts.attributes = [.disabled] }
        children.append(prompts)
        if showsCommands {
            let commands = action("Add Commands", systemImage: "command", destination: .commands)
            if !commandsAvailable { commands.attributes = [.disabled] }
            children.append(commands)
        }
        return UIMenu(children: children)
    }
}

struct ComposerChatButton: UIViewRepresentable {
    let menuEnabled: Bool
    let menu: @MainActor () -> UIMenu
    let onTap: @MainActor () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .custom)
        button.isAccessibilityElement = true
        button.accessibilityIdentifier = "chat-composer-write"
        button.accessibilityLabel = "Write a message"
        button.accessibilityHint = "Touch and hold to add attachments."
        button.addAction(UIAction { [weak coordinator = context.coordinator] _ in
            coordinator?.parent.onTap()
        }, for: .primaryActionTriggered)
        context.coordinator.holdMenu = TronHoldMenu(on: button) { [weak coordinator = context.coordinator] in
            coordinator?.parent.menu()
        }
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        context.coordinator.parent = self
        context.coordinator.holdMenu?.isEnabled = menuEnabled
    }

    @MainActor
    final class Coordinator {
        var parent: ComposerChatButton
        var holdMenu: TronHoldMenu?

        init(parent: ComposerChatButton) {
            self.parent = parent
        }
    }
}

enum PendingPhotoRemoveLayoutPolicy {
    static let previewSide: CGFloat = 64
    static let visibleDiameter: CGFloat = 22
    static let touchTarget: CGFloat = 30

    static var centerOnTopTrailingCornerOffset: CGSize {
        CGSize(width: touchTarget / 2, height: -touchTarget / 2)
    }
}

struct AttachmentThumbnailSurface: View {
    let image: UIImage?
    let name: String
    let mimeType: String

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                VStack(spacing: 4) {
                    Image(systemName: fallbackIcon)
                        .font(TronTypography.sans(size: TronTypography.sizeXL, weight: .semibold))
                        .foregroundStyle(Color.tronBlue)
                    Text(name)
                        .font(TronTypography.secondaryCodeDescription)
                        .foregroundStyle(Color.tronPrimary)
                        .lineLimit(1)
                        .padding(.horizontal, 5)
                }
            }
        }
        .frame(
            width: PendingPhotoRemoveLayoutPolicy.previewSide,
            height: PendingPhotoRemoveLayoutPolicy.previewSide
        )
        .clipped()
        .glassEffect(
            .regular,
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private var fallbackIcon: String {
        if mimeType.hasPrefix("image/") { return "photo.fill" }
        if mimeType == "application/pdf" { return "doc.richtext.fill" }
        return "doc.text.fill"
    }
}

struct PendingAttachmentChip: View {
    let attachment: PendingAttachment
    let onRemove: () -> Void
    @Environment(AppModel.self) private var model
    @State private var showPreview = false

    var body: some View {
        previewBase
            .overlay(alignment: .topTrailing) { removeButton }
            .tronManagedSheet(
                isPresented: $showPreview,
                instance: attachment.id,
                identity: "chat.pending-attachment-preview"
            ) { previewSheet }
    }

    @ViewBuilder
    private var previewBase: some View {
        if !isImage || decodedPreviewImage != nil {
            Button { showPreview = true } label: {
                AttachmentThumbnailSurface(
                    image: decodedPreviewImage,
                    name: attachment.name,
                    mimeType: attachment.mimeType
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Preview \(attachment.name)")
            .accessibilityHint(isImage ? "Opens a photo preview" : "Opens the file preview")
        } else {
            AttachmentThumbnailSurface(
                image: nil,
                name: attachment.name,
                mimeType: attachment.mimeType
            )
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Attached photo \(attachment.name)")
        }
    }

    private var removeButton: some View {
        Button(action: onRemove) {
            ZStack {
                Circle().fill(Color.tronBackground.opacity(0.92))
                Circle().stroke(Color.tronTextMuted.opacity(0.35), lineWidth: 0.5)
                Image(systemName: "xmark")
                    .font(TronTypography.sans(size: TronTypography.sizeCaption, weight: .bold))
                    .foregroundStyle(Color.tronAccent)
            }
            .frame(
                width: PendingPhotoRemoveLayoutPolicy.visibleDiameter,
                height: PendingPhotoRemoveLayoutPolicy.visibleDiameter
            )
            .frame(
                width: PendingPhotoRemoveLayoutPolicy.touchTarget,
                height: PendingPhotoRemoveLayoutPolicy.touchTarget
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove \(attachment.name)")
        .offset(
            x: PendingPhotoRemoveLayoutPolicy.centerOnTopTrailingCornerOffset.width,
            y: PendingPhotoRemoveLayoutPolicy.centerOnTopTrailingCornerOffset.height
        )
    }

    @ViewBuilder
    private var previewSheet: some View {
        if isImage, let thumbnail = decodedPreviewImage,
           let fullPreviewData = attachment.fullPreviewData {
            PendingAttachmentImagePreviewSheet(
                thumbnail: thumbnail,
                fullPreviewData: fullPreviewData,
                prepareFullPreview: model.chatMedia.prepareLocalFullPreview
            )
        } else if isImage, let decodedPreviewImage {
            AttachmentImagePreviewSheet(image: decodedPreviewImage, title: attachment.name)
        } else {
            AttachmentFilePreviewSheet(
                name: attachment.name,
                mimeType: attachment.mimeType,
                source: attachment.fullPreviewData.map {
                    .local(id: attachment.id, data: $0)
                } ?? .unavailable
            )
        }
    }

    private var isImage: Bool {
        attachment.mimeType.lowercased().hasPrefix("image/")
    }

    private var decodedPreviewImage: UIImage? {
        attachment.preparedThumbnail.map { UIImage(cgImage: $0.image) }
    }
}

private struct PendingAttachmentImagePreviewSheet: View {
    let fullPreviewData: Data
    let prepareFullPreview: @MainActor (Data) async throws -> UIImage
    @State private var image: UIImage

    init(
        thumbnail: UIImage,
        fullPreviewData: Data,
        prepareFullPreview: @escaping @MainActor (Data) async throws -> UIImage
    ) {
        self.fullPreviewData = fullPreviewData
        self.prepareFullPreview = prepareFullPreview
        _image = State(initialValue: thumbnail)
    }

    var body: some View {
        AttachmentImagePreviewSheet(image: image)
            .task {
                guard let prepared = try? await prepareFullPreview(fullPreviewData),
                      !Task.isCancelled else { return }
                image = prepared
            }
    }
}
