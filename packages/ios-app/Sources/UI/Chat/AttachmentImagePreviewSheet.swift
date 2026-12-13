import SwiftUI
import UIKit
import TronMobileCore

struct AttachmentImagePage: Identifiable {
    enum Source {
        case local(UIImage)
        case remote(ChatMediaIdentity, placeholder: UIImage?)
    }

    let id: String
    let source: Source
    var title = "Photo"
    var accessibilityLabel = "Preview photo"
    var onTechnicalDetails: (() -> Void)? = nil
}

struct AttachmentImagePreviewSheet: View {
    let pages: [AttachmentImagePage]

    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dismiss) private var dismiss
    @PresentationState private var selection: String?
    @PresentationState private var isZoomed = false

    init(pages: [AttachmentImagePage], selection: String? = nil) {
        self.pages = pages
        _selection = PresentationState(wrappedValue: selection ?? pages[0].id)
    }

    init(image: UIImage, title: String = "Photo") {
        self.init(pages: [AttachmentImagePage(id: "image", source: .local(image), title: title)])
    }

    private var index: Int { pages.firstIndex { $0.id == selection } ?? 0 }

    private var title: String {
        let page = pages[index].title
        guard pages.count > 1 else { return page }
        return Set(pages.map(\.title)).count == 1 ? "\(page) \(index + 1) of \(pages.count)" : "\(page) · \(index + 1) of \(pages.count)"
    }

    var body: some View {
        NavigationStack {
            pager
                .navigationBarTitleDisplayMode(.inline)
                .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
                .toolbar {
                    if let onTechnicalDetails = pages[index].onTechnicalDetails {
                        ToolbarItem(placement: .topBarLeading) {
                            TronSheetInfoButton(accessibilityLabel: "Technical details", accent: .tronAccent,
                                                action: onTechnicalDetails)
                        }
                    }
                    ToolbarItem(placement: .principal) {
                        TronSheetTitle(title: title, accent: .tronAccent)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button { dismiss() } label: {
                            Image(systemName: "checkmark")
                                .font(TronTypography.buttonSM)
                                .tronToolbarAction(accent: .tronAccent)
                        }
                        .accessibilityLabel("Close")
                    }
                }
        }
        .presentationCornerRadius(nil)
        .onChange(of: model.knowledgeDestinationIdentity) { _, _ in
            let stale = pages.contains { page in
                guard case .remote(let identity, _) = page.source else { return false }
                return model.chatMediaDestinationIdentity(blobID: identity.blobID, sessionID: identity.sessionID) != identity
            }
            if stale { dismiss() }
        }
    }

    private var stripBottom: CGFloat {
        max(TronSheetStage.bottomSafeArea - AttachmentImagePreviewLayout.pageControlHeight / 2, AttachmentImagePreviewLayout.margin)
    }

    private var tallestAspect: CGFloat? {
        pages.compactMap { page in
            let image: UIImage? = switch page.source {
            case .local(let image): image
            case .remote(_, let placeholder): placeholder
            }
            guard let size = image?.size, size.width > 0 else { return nil }
            return size.height / size.width
        }.max()
    }

    private var pager: some View {
        let margin = AttachmentImagePreviewLayout.margin
        let paged = pages.count > 1
        let corners = (top: TronSheetStage.topRadius - margin, bottom: AttachmentImagePreviewLayout.photoCornerRadius)
        return VStack(spacing: 0) {
            GeometryReader { geometry in ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    HStack(spacing: 0) {
                        ForEach(Array(pages.enumerated()), id: \.element.id) { offset, page in
                            AttachmentImagePageView(
                                page: page,
                                position: paged ? "\(offset + 1) of \(pages.count)" : nil,
                                selected: offset == index,
                                corners: corners,
                                onZoomStateChange: { isZoomed = $0 }
                            )
                            .padding(margin)
                            .frame(width: geometry.size.width, height: geometry.size.height)
                        }
                    }
                    .scrollTargetLayout()
                }
                .ignoresSafeArea(.container, edges: .bottom)
                .scrollTargetBehavior(.paging)
                .scrollPosition(id: $selection)
                .scrollDisabled(isZoomed)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .scrollIndicators(.hidden)
                .scrollEdgeEffectHidden(true, for: .all)
                .onChange(of: geometry.size.width, initial: true) { proxy.scrollTo(pages[index].id) }
                .tronSheetFitHeight(tallestAspect.map { aspect in
                    geometry.safeAreaInsets.top + (geometry.size.width - 2 * margin) * aspect + 2 * margin
                        + AttachmentImagePreviewLayout.pageControlHeight + stripBottom
                })
            } }
            Group {
                if paged {
                    AttachmentImagePageControl(count: pages.count, index: index) { next in
                        withAnimation(reduceMotion ? nil : .smooth) { selection = pages[next].id }
                    }
                } else {
                    Color.clear
                }
            }
            .frame(height: AttachmentImagePreviewLayout.pageControlHeight)
            .padding(.bottom, stripBottom)
            .opacity(isZoomed ? 0 : 1)
            .allowsHitTesting(!isZoomed)
            .accessibilityHidden(isZoomed)
            .animation(ChatMotion.attachmentPreview(reduceMotion: reduceMotion), value: isZoomed)
        }
        .ignoresSafeArea(.container, edges: .bottom)
    }
}

private enum AttachmentImagePreviewLayout {
    static let margin: CGFloat = 8
    static let photoCornerRadius: CGFloat = 18
    static let pageControlHeight: CGFloat = 28
}

private struct AttachmentImagePageView: View {
    let page: AttachmentImagePage
    let position: String?
    let selected: Bool
    let corners: (top: CGFloat, bottom: CGFloat)
    let onZoomStateChange: (Bool) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @PresentationState private var remoteImage: (identity: ChatMediaIdentity, image: UIImage)?
    @PresentationState private var failed: Bool
    @PresentationState private var leaseID: UUID

    init(page: AttachmentImagePage, position: String?, selected: Bool,
         corners: (top: CGFloat, bottom: CGFloat), onZoomStateChange: @escaping (Bool) -> Void) {
        self.page = page
        self.position = position
        self.selected = selected
        self.corners = corners
        self.onZoomStateChange = onZoomStateChange
        _remoteImage = PresentationState(wrappedValue: nil, key: page.id)
        _failed = PresentationState(wrappedValue: false, key: page.id)
        _leaseID = PresentationState(wrappedValue: UUID(), key: page.id)
    }

    var body: some View {
        Group {
            if let resolvedImage {
                AttachmentZoomableImagePreview(
                    image: resolvedImage,
                    accessibilityLabel: page.accessibilityLabel,
                    accessibilityValue: position,
                    corners: corners,
                    reduceMotion: reduceMotion,
                    onZoomStateChange: onZoomStateChange
                )
            } else if failed {
                TronInfoCard(
                    icon: "photo.badge.exclamationmark",
                    text: "The photo could not be loaded for preview.",
                    accent: .tronAccent
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                TronSheetLoadingState(label: "Loading photo…", accent: .tronAccent)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: "\(String(describing: remoteIdentity))-\(model.knowledgePresentationIdentity)-ready:\(model.connectionState == .connected)-selected:\(selected)",
            presentationActive: presentationActivity.allowsPresentationPublication
        )) { await loadRemoteImage() }
        .onChange(of: selected) { _, selected in if !selected { remoteImage = nil } }
        .onDisappear { cancelRemoteLoad() }
    }

    private var resolvedImage: UIImage? {
        switch page.source {
        case .local(let image): image
        case .remote(let identity, let placeholder): remoteImage?.identity == identity ? remoteImage?.image : placeholder
        }
    }

    private var remoteIdentity: ChatMediaIdentity? {
        guard case .remote(let identity, _) = page.source else { return nil }
        return identity
    }

    private func loadRemoteImage() async {
        guard selected, let identity = remoteIdentity,
              presentationActivity.allowsPresentationPublication,
              model.connectionState == .connected, model.knowledgePresentationIdentity.connectionID != nil,
              model.chatMediaDestinationIdentity(blobID: identity.blobID, sessionID: identity.sessionID) == identity,
              remoteImage?.identity != identity else { return }
        let admission = model.knowledgePresentationIdentity
        failed = false
        do {
            let image = try await model.chatMedia.fullPreview(for: identity, leaseID: leaseID)
            guard !Task.isCancelled, presentationActivity.allowsPresentationPublication,
                  model.knowledgePresentationIdentity == admission else { return }
            remoteImage = (identity, image)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, presentationActivity.allowsPresentationPublication,
                  model.knowledgePresentationIdentity == admission else { return }
            failed = true
        }
    }

    private func cancelRemoteLoad() {
        guard let identity = remoteIdentity else { return }
        model.chatMedia.cancelFullPreview(for: identity, leaseID: leaseID)
    }
}

private struct AttachmentImagePageControl: UIViewRepresentable {
    let count: Int
    let index: Int
    let onSelect: (Int) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIPageControl {
        let control = UIPageControl()
        control.pageIndicatorTintColor = .tertiaryLabel
        control.currentPageIndicatorTintColor = .label
        let coordinator = context.coordinator
        control.addAction(UIAction { [weak control] _ in
            if let control { coordinator.onSelect?(control.currentPage) }
        }, for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UIPageControl, context: Context) {
        context.coordinator.onSelect = onSelect
        control.numberOfPages = count
        control.currentPage = index
    }

    final class Coordinator {
        var onSelect: ((Int) -> Void)?
    }
}

private struct AttachmentZoomableImagePreview: UIViewRepresentable {
    let image: UIImage
    let accessibilityLabel: String
    let accessibilityValue: String?
    let corners: (top: CGFloat, bottom: CGFloat)
    let reduceMotion: Bool
    let onZoomStateChange: (Bool) -> Void

    func makeUIView(context: Context) -> AttachmentImageZoomScrollView {
        AttachmentImageZoomScrollView()
    }

    func updateUIView(_ scrollView: AttachmentImageZoomScrollView, context: Context) {
        scrollView.onZoomStateChange = onZoomStateChange
        scrollView.cornerConfiguration = .corners(topLeftRadius: .fixed(corners.top), topRightRadius: .fixed(corners.top),
                                                  bottomLeftRadius: .fixed(corners.bottom), bottomRightRadius: .fixed(corners.bottom))
        scrollView.reduceMotion = reduceMotion
        scrollView.setImage(image, accessibilityLabel: accessibilityLabel, accessibilityValue: accessibilityValue)
    }
}

private final class AttachmentImageZoomScrollView: UIScrollView, UIScrollViewDelegate {
    var onZoomStateChange: ((Bool) -> Void)?
    var reduceMotion = false

    private let imageView = UIImageView()
    private var fittedSize = CGSize.zero
    private var reportedZoomState = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        configure()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configure()
    }

    private func configure() {
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        bouncesZoom = true
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        backgroundColor = .clear
        contentInsetAdjustmentBehavior = .never
        topEdgeEffect.isHidden = true
        clipsToBounds = true

        imageView.contentMode = .scaleAspectFit
        imageView.clipsToBounds = true
        imageView.layer.cornerCurve = .continuous
        imageView.isAccessibilityElement = true
        imageView.accessibilityTraits = .image
        imageView.accessibilityHint = "Pinch or double tap to zoom"
        addSubview(imageView)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
    }

    func setImage(_ image: UIImage, accessibilityLabel: String, accessibilityValue: String?) {
        imageView.accessibilityLabel = accessibilityLabel
        imageView.accessibilityValue = accessibilityValue
        guard imageView.image !== image else { return }
        imageView.image = image
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let size = imageView.image?.size, size.width > 0, size.height > 0,
              bounds.width > 0, bounds.height > 0 else { return }
        let scale = min(bounds.width / size.width, bounds.height / size.height)
        let fitted = CGSize(width: size.width * scale, height: size.height * scale)
        if abs(fitted.width - fittedSize.width) > 0.5 || abs(fitted.height - fittedSize.height) > 0.5 {
            fittedSize = fitted
            zoomScale = minimumZoomScale
            maximumZoomScale = max(5, fillScale * 2)
            imageView.frame = CGRect(origin: .zero, size: fitted)
            contentSize = fitted
            contentOffset = .zero
            updateZoomState()
        }
        centerImage()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        imageView
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerImage()
        updateZoomState()
    }

    private var fillScale: CGFloat {
        guard fittedSize.width > 0, fittedSize.height > 0 else { return 1 }
        return max(bounds.width / fittedSize.width, bounds.height / fittedSize.height)
    }

    private func centerImage() {
        imageView.center = CGPoint(
            x: contentSize.width * 0.5 + max((bounds.width - contentSize.width) * 0.5, 0),
            y: contentSize.height * 0.5 + max((bounds.height - contentSize.height) * 0.5, 0)
        )
    }

    private func updateZoomState() {
        let zoomed = zoomScale > minimumZoomScale + 0.01
        imageView.layer.cornerRadius = AttachmentImagePreviewLayout.photoCornerRadius / zoomScale
        panGestureRecognizer.isEnabled = zoomed
        guard zoomed != reportedZoomState else { return }
        reportedZoomState = zoomed
        onZoomStateChange?(zoomed)
    }

    @objc private func handleDoubleTap(_ recognizer: UITapGestureRecognizer) {
        if zoomScale > minimumZoomScale + 0.01 {
            setZoomScale(minimumZoomScale, animated: !reduceMotion)
            return
        }
        let targetScale = min(max(fillScale, 2), maximumZoomScale)
        let location = recognizer.location(in: imageView)
        let targetSize = CGSize(width: bounds.width / targetScale, height: bounds.height / targetScale)
        zoom(
            to: CGRect(
                x: location.x - targetSize.width * 0.5,
                y: location.y - targetSize.height * 0.5,
                width: targetSize.width,
                height: targetSize.height
            ),
            animated: !reduceMotion
        )
    }
}
