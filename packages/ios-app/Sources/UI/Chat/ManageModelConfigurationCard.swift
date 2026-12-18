import SwiftUI
import TronMobileCore

struct ManageModelConfigurationCard: View {
    let sessionID: String
    var home = false
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var activity
    @PresentationState private var changing = false
    @PresentationState private var error: String?
    @PresentationState private var pending: PendingReview?
    private struct PendingReview: Identifiable { let id = UUID(); let change: JSONValue; let review: ChangeReview }

    private var target: JSONValue {
        home ? .object(["kind": .string("home")]) : SettingsTarget.sessionGatewayTarget(sessionID)
    }
    private var snapshot: SettingsSnapshot? { model.settingsSnapshot(for: target) }
    private var ref: ResolvedSetting? { snapshot?.resolution.keys.first { $0.key == "model.ref[role=chat]" } }
    private var modelKey: String? {
        guard let value = ref?.value?.objectValue, let provider = value["provider"]?.stringValue,
              let id = value["id"]?.stringValue else { return nil }
        return "\(provider)/\(id)"
    }
    private var thinking: ResolvedSetting? { snapshot?.resolution.keys.first { $0.key == "model.thinking[role=chat]" } }
    private var contextWindow: ResolvedSetting? {
        snapshot?.resolution.keys.first { $0.key == "model.contextWindow" && $0.qualifiers?["model"] == modelKey }
    }
    private var availability: ModelSelectionAvailability {
        if changing { return .applying }
        if let reason = model.modelConfigurationLockedReason(target: target) { return .blocked(reason) }
        return .ready
    }

    var body: some View {
        TronGlassCard {
            VStack(spacing: 0) {
                if let ref {
                    modelRow(ref)
                    if let thinking { TronSettingsDivider(); choiceRow(thinking, title: "Effort", icon: "brain") }
                    if let contextWindow {
                        TronSettingsDivider()
                        choiceRow(contextWindow, title: "Context Window", icon: "gauge.with.dots.needle.50percent")
                    }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(TronTypography.secondaryDescription).foregroundStyle(Color.tronError)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    }
                } else {
                    TronLoadingPlaceholder(label: "Loading model") {
                        VStack(spacing: 0) {
                            TronSettingsRow(icon: "cpu", title: "Model name", titleFont: SessionSummaryTypography.headline)
                            TronSettingsDivider()
                            TronSettingsRow(icon: "brain", title: "Effort")
                            TronSettingsDivider()
                            TronSettingsRow(icon: "gauge.with.dots.needle.50percent", title: "Context Window")
                        }
                    }
                    .accessibilityIdentifier("home-manage-placeholder")
                }
            }
        }
        .environment(\.tronPresentationDependencyRead, PresentationDependencyRead(
            id: .init(target: target, freshness: model.settingsFreshness),
            perform: { try? await model.refreshSettingsSnapshot(for: target) }))
        .tronManagedSheet(item: $pending, identity: { "manage.model.review.\($0.id)" }) { item in
            ChangeReviewSheet(review: item.review, approve: {
                guard pending?.id == item.id else { return }
                pending = nil
                commit(item.change, digest: item.review.digest)
            }, cancel: { pending = nil })
        }
        .controlSize(.small)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(home ? "home-model-summary" : "session-model-summary")
        .task(id: PresentationActivityTaskID(source: model.settingsFreshness, presentationActive: activity.allowsPresentationPublication)) {
            guard activity.allowsPresentationPublication else { return }
            try? await model.refreshSettingsSnapshot(for: target)
        }
    }

    private func modelRow(_ setting: ResolvedSetting) -> some View {
        let value = setting.value?.objectValue
        let selected = model.providerCatalog(for: catalogTarget)?.models.first {
            $0.provider == value?["provider"]?.stringValue && $0.id == value?["id"]?.stringValue
        }
        return TronSettingsRow(icon: "cpu", title: selected?.displayName ?? setting.display, titleFont: SessionSummaryTypography.headline) {
            TronProgressiveSheetLink(accessibilityLabel: "Switch Model", identity: "manage.model.switch") {
                SettingsModelPicker(setting: setting, target: target, title: "Models", selectionAvailability: availability) {
                    change(setting, $0)
                }
            } label: { TronInlineActionLabel("Switch Model") }
            .accessibilityIdentifier("manage-model-switch")
            .accessibilityValue(availability.accessibilityValue)
        }
        .lineLimit(1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(settingsRowIdentifier(setting))
    }

    private var catalogTarget: ProviderCatalogTarget { home ? .global : .session(id: sessionID) }

    private func choiceOptions(for setting: ResolvedSetting) -> [SettingsOption] {
        switch setting.key {
        case "model.thinking[role=chat]":
            return (model.sessionContextPresentation(for: sessionID)?.availableThinkingLevels ?? []).map {
                SettingsOption(value: .string($0), label: ThinkingLevelPresentation.title($0), detail: nil, disabledReason: nil, resource: nil)
            }
        case "model.contextWindow":
            guard !home, let policy = contextWindowPolicy else { return [] }
            var stops: [String: Int] = [:]
            for tokens in [16_000, 32_000, 64_000, 128_000, 256_000, 512_000, 1_000_000, 2_000_000, policy.minimum, policy.maximum, policy.default, policy.effective]
            where (policy.minimum...policy.maximum).contains(tokens) {
                stops[ModelCardFacts.contextLabel(tokens) ?? "\(tokens)"] = tokens
            }
            return stops.sorted { $0.value < $1.value }.map {
                SettingsOption(value: .number(Double($0.value)), label: $0.key, detail: nil, disabledReason: nil, resource: nil)
            }
        default:
            return []
        }
    }

    private var contextWindowPolicy: ContextWindowPolicy? {
        guard let policy = model.sessionContextPresentation(for: sessionID)?.contextWindowPolicy,
              "\(policy.model.provider)/\(policy.model.id)" == modelKey else { return nil }
        return policy
    }

    private func currentChoice(_ setting: ResolvedSetting) -> (value: JSONValue, display: String) {
        guard setting.key == "model.contextWindow", let policy = contextWindowPolicy else { return (setting.value ?? .null, setting.display) }
        return (.number(Double(policy.effective)), ModelCardFacts.contextLabel(policy.effective) ?? setting.display)
    }

    private func choiceRow(_ setting: ResolvedSetting, title: String, icon: String) -> some View {
        let options = choiceOptions(for: setting)
        let current = currentChoice(setting)
        return Group {
            if options.isEmpty {
                TronSettingsRow(icon: icon, title: title) { TronInlineActionLabel(current.display, accent: .tronAccent) }
            } else {
                SettingsChoiceSelectionRow(title: title, icon: icon, value: current.value, display: current.display,
                                           options: options, onChange: { change(setting, $0) })
            }
        }
        .disabled(availability.isApplying || (!options.isEmpty && !availability.canSelect))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(settingsRowIdentifier(setting))
    }

    private func change(_ setting: ResolvedSetting, _ value: JSONValue) {
        guard availability.canSelect, activity.allowsDataPublication else { return }
        var object: [String: JSONValue] = ["key": .string(setting.key), "layer": .string("session"), "op": .string("set"), "value": value]
        if let qualifiers = setting.qualifiers, !qualifiers.isEmpty { object["qualifiers"] = .object(qualifiers.mapValues(JSONValue.string)) }
        let change = JSONValue.object(object)
        let requestTarget = target
        changing = true
        Task { @MainActor in
            do {
                let preview = try await model.previewSettingsChange(target: requestTarget, change: change)
                if let failure = preview.changes.first?.error { error = failure.message; changing = false; return }
                if let review = preview.review, review.requiresTap { changing = false; pending = PendingReview(change: change, review: review); return }
                changing = false
                commit(change, digest: nil)
            } catch is CancellationError {
                changing = false
            } catch {
                changing = false
                self.error = error.localizedDescription
            }
        }
    }

    private func commit(_ change: JSONValue, digest: String?) {
        let requestTarget = target
        changing = true
        Task { @MainActor in
            defer { changing = false }
            do {
                try await model.changeSetting(target: requestTarget, change: change, confirmationDigest: digest)
                model.noteSettingsChanged()
                try? await model.refreshSettingsSnapshot(for: requestTarget)
                error = nil
            } catch is CancellationError {
                return
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

func settingsRowIdentifier(_ setting: ResolvedSetting) -> String {
    "settings-row-" + String(setting.id.unicodeScalars.map { scalar in
        CharacterSet.alphanumerics.contains(scalar) || scalar == "." || scalar == "-" ? Character(scalar) : "_"
    })
}

struct SettingsModelPicker: View {
    let setting: ResolvedSetting
    let target: JSONValue
    let title: String
    var selectionAvailability: ModelSelectionAvailability = .ready
    let onChoose: (JSONValue) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private var catalogTarget: ProviderCatalogTarget {
        if target.objectValue?["kind"]?.stringValue == "session", let id = target.objectValue?["sessionId"]?.stringValue {
            return .session(id: id)
        }
        return .global
    }

    private var selection: Binding<ModelRef?> {
        Binding(
            get: {
                guard let value = setting.value?.objectValue, let provider = value["provider"]?.stringValue,
                      let id = value["id"]?.stringValue else { return nil }
                return ModelRef(provider: provider, id: id)
            },
            set: { ref in
                guard let ref, selectionAvailability.canSelect else { return }
                if ref != selection.wrappedValue {
                    onChoose(.object(["provider": .string(ref.provider), "id": .string(ref.id)]))
                }
                dismiss()
            }
        )
    }

    var body: some View {
        let models = model.providerCatalog(for: catalogTarget)?.models.filter { $0.available && !(target.objectValue?["kind"]?.stringValue == "home" && $0.virtual) }
        Group {
            if let models, models.isEmpty {
                TronPlaceholderState(title: "No Models", detail: "No available model can be used here.", icon: "cpu")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let models {
                ModelPicker(selection: selection, models: models, selectionAvailability: selectionAvailability)
            } else {
                TronSheetLoadingState(label: "Loading models…")
            }
        }
            .tronNavigationTitle(title, icon: selectionAvailability.isBlocked ? "lock" : nil)
            .task { await model.refreshProviders(target: catalogTarget) }
    }
}
