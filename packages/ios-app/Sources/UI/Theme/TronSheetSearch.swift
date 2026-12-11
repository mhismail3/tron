import SwiftUI

struct TronSheetSearchScope<Value: Hashable>: Identifiable {
    let label: String
    let value: Value
    var id: Value { value }
}

private struct TronSheetSearchModifier<Scope: Hashable, Results: View>: ViewModifier {
    @Binding var text: String
    @Binding var isPresented: Bool
    let prompt: String
    let scope: Binding<Scope>?
    let scopes: [TronSheetSearchScope<Scope>]
    let placement: ToolbarItemPlacement
    let results: Results
    @Environment(\.tronSettingsVisualTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool

    private var accent: Color { TronSheetTint.resolve(nil, theme: theme) }
    private var motion: Animation { ChatMotion.transcriptViewReveal(reduceMotion: reduceMotion) }

    func body(content: Content) -> some View {
        ZStack {
            content
                .environment(\.tronSheetKeyboardLifts, false)
                .opacity(isPresented ? 0 : 1)
                .allowsHitTesting(!isPresented)
                .accessibilityHidden(isPresented)
            if isPresented {
                VStack(spacing: 0) {
                    field
                    if let scope { chips(scope) }
                    results
                        .environment(\.tronSheetFitsContent, false)
                        .tronSheetFitReports(false)
                        .scrollDismissesKeyboard(.interactively)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("tron-sheet-search-results")
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: -8)))
            }
        }
        .tronSheetHoldsHeight(isPresented)
        .interactiveDismissDisabled(isPresented)
        .toolbar {
            if !isPresented {
                ToolbarItem(placement: placement) {
                    Button {
                        withAnimation(motion) { isPresented = true } completion: { focused = true }
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(TronTypography.buttonSM)
                            .tronToolbarAction()
                    }
                    .accessibilityLabel("Search")
                    .accessibilityIdentifier("tron-sheet-search-button")
                }
            }
        }
    }

    private var field: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold))
                    .accessibilityHidden(true)
                TextField(prompt, text: $text)
                    .font(TronTypography.sans(size: TronTypography.sizeBody))
                    .foregroundStyle(Color.tronPrimary)
                    .tint(accent)
                    .focused($focused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("tron-sheet-search-field")
                if !text.isEmpty {
                    Button { text = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(TronTypography.sans(size: TronTypography.sizeBody))
                            .frame(minWidth: 28, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear")
                    .accessibilityIdentifier("tron-sheet-search-clear")
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .glassEffect(.regular.interactive(), in: Capsule())
            Button(action: close) {
                Image(systemName: "xmark")
                    .font(TronTypography.buttonSM)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: Circle())
            .accessibilityLabel("Cancel search")
            .accessibilityIdentifier("tron-sheet-search-cancel")
        }
        .foregroundStyle(accent)
        .padding(.horizontal, TronSheetLayout.inset)
        .padding(.vertical, 8)
    }

    private func close() {
        focused = false
        text = ""
        withAnimation(motion) { isPresented = false }
    }

    private func chips(_ scope: Binding<Scope>) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(scopes) { option in
                    let selected = scope.wrappedValue == option.value
                    Button { scope.wrappedValue = option.value } label: {
                        Text(option.label)
                            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .glassEffect(.regular.tint(accent.opacity(selected ? 0.22 : 0)).interactive(), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .frame(minHeight: 44)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, TronSheetLayout.inset)
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("tron-sheet-search-scopes")
    }
}

extension View {
    func tronSheetSearch<Results: View>(text: Binding<String>, isPresented: Binding<Bool>, prompt: String,
                                        placement: ToolbarItemPlacement = .topBarTrailing, @ViewBuilder results: () -> Results) -> some View {
        modifier(TronSheetSearchModifier<Int, Results>(text: text, isPresented: isPresented, prompt: prompt,
                                                       scope: nil, scopes: [], placement: placement, results: results()))
    }

    func tronSheetSearch<Scope: Hashable, Results: View>(
        text: Binding<String>, isPresented: Binding<Bool>, prompt: String, scope: Binding<Scope>,
        scopes: [TronSheetSearchScope<Scope>], placement: ToolbarItemPlacement,
        @ViewBuilder results: () -> Results
    ) -> some View {
        modifier(TronSheetSearchModifier(text: text, isPresented: isPresented, prompt: prompt,
                                         scope: scope, scopes: scopes, placement: placement, results: results()))
    }
}

enum TronSymbol {
    static let filter = "line.3.horizontal.decrease"
    static let filterActive = "line.3.horizontal.decrease.circle.fill"
}

struct TronFilterMenu<Content: View>: View {
    let isFiltered: Bool
    let identifier: String
    var accent: Color? = nil
    var reset: (title: String, action: () -> Void)? = nil
    @ViewBuilder let content: () -> Content

    var body: some View {
        Menu {
            if let reset {
                Toggle(reset.title, isOn: Binding(get: { !isFiltered }, set: { if $0 { reset.action() } }))
                content().pickerStyle(.menu)
            } else {
                content()
            }
        } label: {
            Image(systemName: isFiltered ? TronSymbol.filterActive : TronSymbol.filter)
                .font(TronTypography.buttonSM)
                .contentTransition(.symbolEffect(.replace))
                .tronToolbarAction(accent: accent)
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Filter")
        .accessibilityValue(isFiltered ? "Filtered" : "All")
        .accessibilityIdentifier(identifier)
    }
}

struct TronFilterPicker<Value: Hashable>: View {
    let title: String
    @Binding var selection: Value
    let options: [(title: String, value: Value)]

    var body: some View {
        Picker(title, selection: $selection) {
            ForEach(options, id: \.value) { Text($0.title).tag($0.value) }
        }
    }
}
