import SwiftUI

struct TronSheetInfoCard<Header: View>: View {
    let text: String
    let header: Header

    init(_ text: String, @ViewBuilder header: () -> Header = { EmptyView() }) {
        self.text = text
        self.header = header()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: TronListMetrics.lineGap) {
            header
            TronCaption(text)
        }
        .padding(.horizontal, TronListMetrics.horizontalPadding)
        .padding(.vertical, TronListMetrics.verticalPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tronGlassSurface(cornerRadius: TronListMetrics.cornerRadius)
        .containerValue(\.tronSettingsSection, false)
    }
}

extension View {
    func tronSettingsCaption(_ text: String?) -> some View {
        VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
            self
            if let text { TronSheetInfoCard(text) }
        }
    }
}

struct TronSettingsNotice: View {
    let message: String
    var title: String? = nil
    var icon: String = "exclamationmark.triangle"
    var accent: Color = .tronAmber
    var retry: (() -> Void)? = nil

    var body: some View {
        TronSettingsRow(icon: icon, title: title ?? message, subtitle: title == nil ? nil : message,
                        accent: accent, titleFont: title == nil ? TronTypography.bodySM : TronTypography.body) {
            if let retry {
                Button(action: retry) { TronInlineActionLabel("Retry", accent: accent) }
                    .buttonStyle(.plain)
            }
        }
        .tronSettingsVisualTheme(accent: accent)
        .tronGlassSurface()
    }
}

struct TronSelectionRow<Choices: View>: View {
    let icon: String
    let title: String
    var detail: String? = nil
    let value: String
    var accent: Color = .tronAccent
    @ViewBuilder let choices: () -> Choices

    var body: some View {
        TronSettingsRow(icon: icon, title: title, subtitle: detail, accent: accent) {
            TronInlineMenu(value, accent: accent, content: choices)
                .accessibilityLabel(title)
                .accessibilityValue(value)
        }
    }
}

struct TronChoice<ID: Hashable>: Identifiable {
    let id: ID
    let label: String
    var detail: String? = nil
    var disabledReason: String? = nil
}

struct TronChoiceRow<ID: Hashable>: View {
    let icon: String
    let title: String
    var detail: String? = nil
    let choices: [TronChoice<ID>]
    let selected: ID?
    var accent: Color = .tronAccent
    let onChoose: (ID) -> Void

    var body: some View {
        TronSelectionSheetRow(icon: icon, title: title, detail: detail,
                              value: choices.first { $0.id == selected }?.label ?? "None", accent: accent) {
            TronChoicePicker(title: title, choices: choices, selected: selected, onChoose: onChoose)
        }
    }
}

struct TronChoicePicker<ID: Hashable>: View {
    let title: String
    let choices: [TronChoice<ID>]
    let selected: ID?
    var optionIdentifierPrefix = "settings-option-"
    let onChoose: (ID) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView(.vertical) {
            LazyVStack(alignment: .leading, spacing: 8) {
                ForEach(choices) { choice in
                    TronCatalogOptionRow(title: choice.label, summary: choice.disabledReason, detail: choice.detail,
                                         icon: "circle", isSelected: choice.id == selected,
                                         isEnabled: choice.disabledReason == nil) {
                        if choice.id != selected { TronHaptics.shared.play(.selectionChanged) }
                        onChoose(choice.id)
                        dismiss()
                    }
                    .accessibilityIdentifier(optionIdentifierPrefix + choice.label)
                }
            }
            .tronSheetContentInsets(top: 12)
        }
        .tronScrollEdgeChrome()
        .tronNavigationTitle(title)
    }
}

struct TronSelectionSheetRow<Destination: View>: View {
    let icon: String
    let title: String
    var detail: String? = nil
    let value: String
    var accessibilityLabel: String? = nil
    var accent: Color = .tronAccent
    var valueFixed = false
    @ViewBuilder let destination: () -> Destination
    @Environment(\.tronSettingsVisualTheme) private var theme

    var body: some View {
        TronSettingsRow(icon: icon, title: title, subtitle: detail, accent: accent) {
            TronProgressiveSheetLink(accessibilityLabel: accessibilityLabel ?? title, accent: theme?.accent ?? accent, destination: destination) {
                TronInlineActionLabel(value, accent: accent)
                    .fixedSize(horizontal: valueFixed, vertical: false)
            }
            .accessibilityValue(value)
        }
    }
}

struct TronCatalogOptionRow: View {
    let title: String
    var summary: String? = nil
    var detail: String? = nil
    var detailIsIdentifier = false
    var badge: String? = nil
    var icon: String = "cpu"
    let isSelected: Bool
    var isApplying = false
    var isEnabled = true
    let action: () -> Void
    @Environment(\.tronSettingsVisualTheme) private var theme

    private var accent: Color { theme?.accent ?? (isSelected ? .tronAccent : .tronSlate) }

    var body: some View {
        TronFeedCard(cornerRadius: 14) {
            Button(action: action) {
                TronSettingsRow(icon: isSelected ? "checkmark.circle.fill" : icon,
                                title: title, subtitle: summary, accent: accent,
                                subtitleColor: .tronPrimary,
                                footnote: detail, footnoteIsIdentifier: detailIsIdentifier,
                                iconIsLoading: isSelected && isApplying) {
                    if let badge { TronStatusPill(text: badge, accent: .tronCyan) }
                }
            }
            .buttonStyle(.plain)
        }
        .disabled(!isEnabled)
        .accessibilityLabel([title, summary, detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityValue(isSelected && isApplying ? "Applying configuration" : isSelected ? "Selected" : "")
    }
}

struct TronNumberSettingRow: View {
    let icon: String
    let title: String
    var detail: String? = nil
    @Binding var value: Int
    var accent: Color = .tronAccent
    var stagedText: Binding<String?>? = nil
    @State private var text: String?
    @State private var acceptedBinding: Binding<Int>?
    @State private var invalid = false
    @FocusState private var focused: Bool

    private var textBinding: Binding<String> {
        Binding(
            get: {
                if let stagedText { return stagedText.wrappedValue ?? String(value) }
                return text ?? String(value)
            },
            set: { next in
                if let stagedText {
                    stagedText.wrappedValue = next
                } else {
                    if text == nil { acceptedBinding = $value }
                    text = next
                }
                invalid = false
            }
        )
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 0) {
            TronSettingsRow(icon: icon, title: title, subtitle: detail, accent: accent) {
                TextField(title, text: textBinding)
                    .keyboardType(.numbersAndPunctuation)
                    .tronInlineField(numeric: true)
                    .multilineTextAlignment(.trailing)
                    .frame(width: 118)
                    .accessibilityLabel(title)
                    .tronTextEntryDone(focus: $focused)
            }
            if invalid {
                Text(Self.invalidInputMessage)
                    .font(TronTypography.secondaryDescription)
                    .foregroundStyle(Color.tronPrimary)
                    .padding(.horizontal, TronListMetrics.horizontalPadding)
                    .padding(.bottom, 12)
            }
        }
        .onSubmit { commit() }
        .onChange(of: focused) { _, active in if !active { commit() } }
        .onDisappear { commit() }
    }

    private func commit() {
        guard stagedText == nil, let text else { return }
        guard let number = Self.parse(text) else { invalid = true; return }
        if let acceptedBinding, acceptedBinding.wrappedValue != number { acceptedBinding.wrappedValue = number }
        discard()
    }

    private func discard() {
        guard stagedText == nil else { return }
        text = nil
        acceptedBinding = nil
        invalid = false
    }

    static let invalidInputMessage = "Enter a whole number without separators."

    nonisolated static func parse(_ text: String) -> Int? {
        Int(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

struct TronTextSettingRow: View {
    let icon: String
    let title: String
    var detail: String? = nil
    @Binding var value: String
    var keyboard: UIKeyboardType = .default
    var accent: Color = .tronAccent

    var body: some View {
        TronSettingsRow(icon: icon, title: title, subtitle: detail, accent: accent) {
            TextField(title, text: $value, prompt: Text("(empty)").foregroundStyle(Color.tronTextMuted))
                .keyboardType(keyboard)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .tronInlineField(monospaced: true)
                .multilineTextAlignment(.trailing)
                .frame(minWidth: 100, maxWidth: 220)
                .accessibilityLabel(title)
                .tronTextEntryDone()
        }
    }
}

extension Binding {
    func update(_ change: (inout Value) -> Void) {
        var next = wrappedValue
        change(&next)
        wrappedValue = next
    }
}

struct TronSettingsCodeRow: View {
    let text: String

    var body: some View {
        Text(verbatim: text)
            .font(TronTypography.code(size: TronTypography.sizeBodySM))
            .foregroundStyle(Color.tronPrimary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, TronListMetrics.horizontalPadding)
            .padding(.vertical, TronSpacing.xl)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
