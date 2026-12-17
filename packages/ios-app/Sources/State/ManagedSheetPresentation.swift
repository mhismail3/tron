import Foundation
import OSLog
import SwiftUI

struct PresentationDismissalLease: Equatable {
    struct Transition: Equatable {
        let retired: PresentationSurfaceToken?
        let registered: PresentationSurfaceToken?
        var neverAppeared: PresentationSurfaceToken? = nil
    }

    private(set) var generation = UUID()
    private(set) var registeredToken: PresentationSurfaceToken?
    private(set) var dismissingToken: PresentationSurfaceToken?
    private(set) var awaitingAppearance: PresentationSurfaceToken?

    func contentToken(identity: String) -> PresentationSurfaceToken {
        if let registeredToken, registeredToken.id == identity { return registeredToken }
        if let dismissingToken, dismissingToken.id == identity { return dismissingToken }
        return PresentationSurfaceToken(id: identity, generation: generation)
    }

    mutating func register(identity: String) -> PresentationSurfaceToken? {
        guard registeredToken == nil, dismissingToken == nil else { return nil }
        let token = PresentationSurfaceToken(id: identity, generation: generation)
        registeredToken = token
        return token
    }

    mutating func replace(identity: String) -> Transition {
        guard dismissingToken == nil else { return Transition(retired: nil, registered: nil) }
        guard registeredToken?.id != identity else {
            return Transition(retired: nil, registered: nil)
        }
        let retired = registeredToken
        registeredToken = nil
        generation = UUID()
        let neverAppeared = endAppearance(of: retired.map { [$0] } ?? [])
        return Transition(retired: retired, registered: register(identity: identity), neverAppeared: neverAppeared)
    }

    mutating func expectAppearance(of token: PresentationSurfaceToken?) {
        if let token { awaitingAppearance = token }
    }

    mutating func contentAppeared(_ token: PresentationSurfaceToken) -> Bool {
        guard awaitingAppearance == token else { return false }
        awaitingAppearance = nil
        return true
    }

    private mutating func endAppearance(of tokens: [PresentationSurfaceToken]) -> PresentationSurfaceToken? {
        guard let awaiting = awaitingAppearance, tokens.contains(awaiting) else { return nil }
        awaitingAppearance = nil
        return awaiting
    }

    mutating func beginDismissal() {
        guard dismissingToken == nil, let registeredToken else { return }
        dismissingToken = registeredToken
        self.registeredToken = nil
    }

    mutating func completeDismissal(nextIdentity: String?) -> Transition {
        guard let retired = dismissingToken else {
            return Transition(retired: nil, registered: nil)
        }
        dismissingToken = nil
        generation = UUID()
        let neverAppeared = endAppearance(of: [retired])
        let registered = nextIdentity.flatMap { register(identity: $0) }
        return Transition(retired: retired, registered: registered, neverAppeared: neverAppeared)
    }

    mutating func retireAll() -> (tokens: [PresentationSurfaceToken], neverAppeared: PresentationSurfaceToken?) {
        let tokens = [registeredToken, dismissingToken].compactMap { $0 }
        registeredToken = nil
        dismissingToken = nil
        generation = UUID()
        return (tokens, endAppearance(of: tokens))
    }
}

enum ManagedSheetPresentationSignal {
    private static let logger = Logger(subsystem: "com.tron.mobile", category: "ManagedSheetPresentation")

    @MainActor static func neverAppeared(_ token: PresentationSurfaceToken?, site: String) {
        guard let token else { return }
        #if HOSTED_TEST
        HostedPresentationProbe.record?("never-appeared", "\(token.id)@\(site)")
        #endif
        logger.fault("managed-sheet.never-appeared identity=\(token.id, privacy: .public) site=\(site, privacy: .public)")
    }

    static func fault(_ message: String) {
        logger.fault("\(message, privacy: .public)")
    }
}

@MainActor
final class ManagedSheetPresenterClaims {
    private var live: Set<UUID> = []

    func appear(_ claimant: UUID) { live.insert(claimant) }
    func disappear(_ claimant: UUID) { live.remove(claimant) }

    func willPresent(site: String) {
        guard live.count > 1 else { return }
        let message = "Managed sheet presenter \(site) is shared by \(live.count) live views; a repeated presenter needs a distinct identity or instance:"
        ManagedSheetPresentationSignal.fault(message)
        #if HOSTED_TEST
        preconditionFailure(message)
        #endif
    }
}

@MainActor
private struct ManagedSheetAttachment: DynamicProperty {
    @Environment(\.tronPresentationDependencyRead) private var nativeDependencyRead
    @Environment(\.scenePhase) private var nativeScenePhase
    @Environment(\.self) private var nativeEnvironment
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var parent
    @Environment(\.tronPresentationStateStore) private var sceneStateStore
    @Environment(\.tronPresentationStateScope) private var parentStateScope
    @PresentationState var lease: PresentationDismissalLease
    @PresentationState private var nativeHost = RetainedNativeSheetHost()
    @PresentationState var claims: ManagedSheetPresenterClaims
    @State private var claimant = UUID() // view-local: this view's claim on the shared key
    @State private var localStateStore = PresentationStateStore() // view-local: standalone fallback outside a scene store
    private let key: String

    init(key: String) {
        self.key = key
        _lease = PresentationState(wrappedValue: PresentationDismissalLease(), key: "presenter\(key)")
        _nativeHost = PresentationState(wrappedValue: RetainedNativeSheetHost(), key: "native\(key)")
        _claims = PresentationState(wrappedValue: ManagedSheetPresenterClaims(), key: "claims\(key)")
    }

    var stateStore: PresentationStateStore { sceneStateStore ?? localStateStore }

    var parentPath: String { parentStateScope?.path ?? "nil" }

    func statePath(_ identity: String) -> String {
        PresentationStateStore.path(parent: parentStateScope, identity: identity)
    }

    func surface<Content: View>(identity: String, statePath: String, keepsParentViewport: Bool = false, haptic: TronHaptic?,
                                @ViewBuilder content: @escaping () -> Content) -> some View {
        let token = lease.contentToken(identity: identity)
        return TronPresentationSurface(token: token, parent: parent, keepsParentViewport: keepsParentViewport) {
            content().environment(\.chatOwnsStatusBar, false).tronContentFitSheet()
        }
        .tronPadSheetPresentation()
        .scrollIndicators(.hidden)
        .truncationMode(.middle)
        .environment(\.tronPresentationStateScope, stateStore.scope(path: statePath))
        .onAppear { if lease.contentAppeared(token), let haptic { TronHaptics.shared.play(haptic) } }
    }

    func attach(_ content: some View, host: some View, presented: Bool, onRemoval: @escaping @MainActor () -> Void,
                onRetire: @escaping @MainActor () -> Void) -> some View {
        var environment = nativeEnvironment
        environment.scenePhase = nativeScenePhase
        environment.tronPresentationDependencyRead = nativeDependencyRead
        environment.isEnabled = true
        let source = NativeSheetSource(owner: nativeHost, content: AnyView(host), environment: environment, onRemoval: onRemoval)
        return content
            .transformPreference(NativeSheetSources.self) { $0.append(source) }
            .transformPreference(TronPadSheetPresented.self) { $0 = $0 || presented }
            .onPresentationRetire(fileID: "native-source\(key)", line: 0, perform: onRetire)
            .onAppear { claims.appear(claimant) }
            .onDisappear { claims.disappear(claimant) }
    }

    func redraw(_ host: some View) {
        nativeHost.redraw(AnyView(host))
    }

    func register(_ token: PresentationSurfaceToken, dependencies: Set<PresentationRefreshDependency>?,
                  keepsParentViewport: Bool = false) {
        coordinator?.register(token, parent: parent, dependencies: dependencies, keepsParentViewport: keepsParentViewport)
    }

    func apply(_ transition: PresentationDismissalLease.Transition, site: String,
               dependencies: Set<PresentationRefreshDependency>?, keepsParentViewport: Bool = false) {
        ManagedSheetPresentationSignal.neverAppeared(transition.neverAppeared, site: site)
        if let retired = transition.retired { coordinator?.retire(retired) }
        if let registered = transition.registered {
            register(registered, dependencies: dependencies, keepsParentViewport: keepsParentViewport)
        }
    }

    func completeDismissal(next: String?, probe: @autoclosure () -> String, site: String, dependencies: Set<PresentationRefreshDependency>?,
                           keepsParentViewport: Bool = false) -> PresentationSurfaceToken? {
        #if HOSTED_TEST
        HostedPresentationProbe.record?("native-dismiss", "\(probe()) source-attached=\(nativeHost.isAttached)")
        #endif
        if lease.dismissingToken == nil, next == nil { lease.beginDismissal() }
        let transition = lease.completeDismissal(nextIdentity: next)
        apply(transition, site: site, dependencies: dependencies, keepsParentViewport: keepsParentViewport)
        lease.expectAppearance(of: transition.registered)
        return transition.retired
    }

    func retire(site: String, statePath: String?) {
        let retired = lease.retireAll()
        ManagedSheetPresentationSignal.neverAppeared(retired.neverAppeared, site: site)
        for token in retired.tokens { coordinator?.retire(token) }
        if let statePath { stateStore.retire(path: statePath) }
        if nativeHost.isInstalled {
            nativeHost.presentationDidRetire()
            nativeHost = RetainedNativeSheetHost()
        }
    }
}

private struct TronManagedSheetModifier<SheetContent: View>: ViewModifier {
    @Binding var isPresented: Bool
    let identity: String
    let dependencies: Set<PresentationRefreshDependency>?
    let keepsPresenterViewport: Bool
    let site: String
    let onDismiss: (() -> Void)?
    let haptic: TronHaptic?
    @ViewBuilder let sheetContent: () -> SheetContent
    private var attachment: ManagedSheetAttachment

    init(isPresented: Binding<Bool>, identity: String, dependencies: Set<PresentationRefreshDependency>?,
         keepsPresenterViewport: Bool, site: String, onDismiss: (() -> Void)?,
         haptic: TronHaptic?, sheetContent: @escaping () -> SheetContent) {
        _isPresented = isPresented
        self.identity = identity
        self.dependencies = dependencies
        self.keepsPresenterViewport = keepsPresenterViewport
        self.site = site
        self.onDismiss = onDismiss
        self.haptic = haptic
        self.sheetContent = sheetContent
        attachment = ManagedSheetAttachment(key: ":\(identity)@\(site)")
    }

    private var statePath: String { attachment.statePath("\(identity)@\(site)") }

    func body(content: Content) -> some View {
        attachment.attach(content.onChange(of: isPresented, initial: true) { wasPresented, presented in
            #if HOSTED_TEST
            HostedPresentationProbe.record?("binding", "\(identity) \(wasPresented)→\(presented) parent=\(attachment.parentPath)")
            #endif
            if presented {
                if !wasPresented { attachment.claims.willPresent(site: "\(identity)@\(site)") }
                if let token = attachment.lease.register(identity: identity) {
                    attachment.register(token, dependencies: dependencies, keepsParentViewport: keepsPresenterViewport)
                    if !wasPresented { attachment.lease.expectAppearance(of: token) }
                }
            } else {
                attachment.lease.beginDismissal()
            }
        }, host: host($isPresented, onDismiss: didDismiss), presented: isPresented, onRemoval: sourceDidDisappear, onRetire: retire)
    }

    private func host(_ presented: Binding<Bool>, onDismiss: @escaping () -> Void) -> some View {
        Color.clear.accessibilityHidden(true).sheet(isPresented: presented, onDismiss: onDismiss) {
            attachment.surface(identity: identity, statePath: statePath, keepsParentViewport: keepsPresenterViewport,
                               haptic: haptic, content: sheetContent)
        }
    }

    private func sourceDidDisappear() {
        guard isPresented else { return retire() }
        isPresented = false
        attachment.redraw(host(.constant(false), onDismiss: retire))
    }

    private func retire() {
        if isPresented { isPresented = false }
        attachment.retire(site: site, statePath: statePath)
    }

    private func didDismiss() {
        let retired = attachment.completeDismissal(next: isPresented ? identity : nil, probe: "\(identity) presented=\(isPresented)", site: site,
                                                   dependencies: dependencies, keepsParentViewport: keepsPresenterViewport)
        guard !isPresented else { return }
        attachment.stateStore.retire(path: statePath)
        if retired != nil { onDismiss?() }
    }
}

private struct TronManagedItemSheetModifier<Item: Identifiable, SheetContent: View>: ViewModifier {
    @Binding var item: Item?
    let dependencies: ((Item) -> Set<PresentationRefreshDependency>)?
    let identity: (Item) -> String
    let present: ((Item) -> Bool)?
    let site: String
    let onDismiss: (() -> Void)?
    let haptic: TronHaptic?
    @ViewBuilder let sheetContent: (Item) -> SheetContent
    private var attachment: ManagedSheetAttachment
    @PresentationState private var presentedStatePath: String?

    init(item: Binding<Item?>, identity: @escaping (Item) -> String, present: ((Item) -> Bool)?,
         dependencies: ((Item) -> Set<PresentationRefreshDependency>)?, site: String,
         onDismiss: (() -> Void)?, haptic: TronHaptic?, sheetContent: @escaping (Item) -> SheetContent) {
        _item = item
        self.identity = identity
        self.present = present
        self.dependencies = dependencies
        self.site = site
        self.onDismiss = onDismiss
        self.haptic = haptic
        self.sheetContent = sheetContent
        attachment = ManagedSheetAttachment(key: "@\(site)")
        _presentedStatePath = PresentationState(wrappedValue: nil, key: "presented-path@\(site)")
    }

    private func statePath(_ value: Item) -> String { attachment.statePath("\(identity(value))#\(value.id)@\(site)") }

    func body(content: Content) -> some View {
        attachment.attach(content.onChange(of: item.map(identity), initial: true) { previous, current in
            if previous == nil, current != nil { attachment.claims.willPresent(site: site) }
            let registered = itemChanged()
            if previous == nil, current != nil { attachment.lease.expectAppearance(of: registered) }
        }
        .onChange(of: item.map { present?($0) ?? true } ?? true) { _, live in if !live { item = nil } }, host: host($item, onDismiss: didDismiss), presented: item != nil, onRemoval: sourceDidDisappear, onRetire: retire)
    }

    private func host(_ presented: Binding<Item?>, onDismiss: @escaping () -> Void) -> some View {
        Color.clear.accessibilityHidden(true).sheet(item: presented, onDismiss: onDismiss) { value in
            attachment.surface(identity: identity(value), statePath: statePath(value), haptic: haptic) { sheetContent(value) }
        }
    }

    private func sourceDidDisappear() {
        guard item != nil else { return retire() }
        item = nil
        attachment.redraw(host(.constant(nil), onDismiss: retire))
    }

    private func retire() {
        if item != nil { item = nil }
        attachment.retire(site: site, statePath: presentedStatePath)
        presentedStatePath = nil
    }

    private func itemChanged() -> PresentationSurfaceToken? {
        guard let item else {
            attachment.lease.beginDismissal()
            return nil
        }
        let path = statePath(item)
        if let presentedStatePath, presentedStatePath != path { attachment.stateStore.retire(path: presentedStatePath) }
        presentedStatePath = path
        let itemIdentity = identity(item)
        if attachment.lease.registeredToken == nil {
            guard let token = attachment.lease.register(identity: itemIdentity) else { return nil }
            attachment.register(token, dependencies: dependencies?(item))
            return token
        }
        let transition = attachment.lease.replace(identity: itemIdentity)
        attachment.apply(transition, site: site, dependencies: dependencies?(item))
        if transition.neverAppeared != nil { attachment.lease.expectAppearance(of: transition.registered) }
        return transition.registered
    }

    private func didDismiss() {
        let next = item.map(identity)
        let retired = attachment.completeDismissal(next: next, probe: next ?? "nil", site: site, dependencies: item.flatMap { dependencies?($0) })
        guard item == nil else { return }
        if let presentedStatePath {
            attachment.stateStore.retire(path: presentedStatePath)
            self.presentedStatePath = nil
        }
        if retired != nil { onDismiss?() }
    }
}

private struct TronManagedSystemPresentationModifier: ViewModifier {
    @Binding var isPresented: Bool
    let identity: String
    @Environment(\.tronPresentationActivityCoordinator) private var coordinator
    @Environment(\.tronPresentationSurfaceToken) private var parent
    @State private var generation = UUID()
    @State private var registered = false

    private var token: PresentationSurfaceToken {
        PresentationSurfaceToken(id: identity, generation: generation)
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: isPresented, initial: true) { wasPresented, presented in
                if presented {
                    coordinator?.register(token, parent: parent)
                    registered = true
                    if !wasPresented { TronHaptics.shared.play(.sheetPresented) }
                } else if registered {
                    coordinator?.retire(token)
                    registered = false
                    generation = UUID()
                }
            }
            .onDisappear {
                if registered { coordinator?.retire(token) }
                registered = false
            }
    }
}

extension View {
    func tronManagedSheet<SheetContent: View>(
        isPresented: Binding<Bool>,
        instance: String? = nil,
        identity: String,
        dependencies: Set<PresentationRefreshDependency>? = nil,
        keepsPresenterViewport: Bool = false,
        onDismiss: (() -> Void)? = nil,
        presentationHaptic: TronHaptic? = .sheetPresented,
        fileID: String = #fileID,
        line: Int = #line,
        @ViewBuilder content: @escaping () -> SheetContent
    ) -> some View {
        modifier(TronManagedSheetModifier(
            isPresented: isPresented,
            identity: identity,
            dependencies: dependencies,
            keepsPresenterViewport: keepsPresenterViewport,
            site: "\(fileID):\(line)" + (instance.map { "#\($0)" } ?? ""),
            onDismiss: onDismiss,
            haptic: presentationHaptic,
            sheetContent: content
        ))
    }

    func tronManagedSheet<Item: Identifiable, SheetContent: View>(
        item: Binding<Item?>,
        instance: String? = nil,
        identity: @escaping (Item) -> String,
        present: ((Item) -> Bool)? = nil,
        dependencies: ((Item) -> Set<PresentationRefreshDependency>)? = nil,
        onDismiss: (() -> Void)? = nil,
        presentationHaptic: TronHaptic? = .sheetPresented,
        fileID: String = #fileID,
        line: Int = #line,
        @ViewBuilder content: @escaping (Item) -> SheetContent
    ) -> some View {
        modifier(TronManagedItemSheetModifier(
            item: item,
            identity: identity,
            present: present,
            dependencies: dependencies,
            site: "\(fileID):\(line)" + (instance.map { "#\($0)" } ?? ""),
            onDismiss: onDismiss,
            haptic: presentationHaptic,
            sheetContent: content
        ))
    }

    func tronManagedSystemPresentation(
        isPresented: Binding<Bool>,
        identity: String
    ) -> some View {
        modifier(TronManagedSystemPresentationModifier(
            isPresented: isPresented,
            identity: identity
        ))
    }

    func tronPresentationSurface(
        id: String,
        dependencies: Set<PresentationRefreshDependency>? = nil,
        onMount: ((PresentationSurfaceToken) -> Void)? = nil,
        onRetire: ((PresentationSurfaceToken) -> Void)? = nil
    ) -> some View {
        TronPresentationSurface(id: id, dependencies: dependencies, onMount: onMount, onRetire: onRetire) { self }
    }
}
