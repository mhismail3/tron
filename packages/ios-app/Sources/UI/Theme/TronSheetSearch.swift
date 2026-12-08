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
    let results: Results
    @Environment(\.tronSettingsVisualTheme) private var theme

    func body(content: Content) -> some View {
        ZStack {
            content
                .opacity(isPresented ? 0 : 1)
                .allowsHitTesting(!isPresented)
                .accessibilityHidden(isPresented)
            if isPresented {
                VStack(spacing: 0) {
                    if let scope { chips(scope) }
                    results
                        .environment(\.tronSheetFitsContent, false)
                        .tronSheetFitReports(false)
                        .scrollDismissesKeyboard(.interactively)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("tron-sheet-search-results")
            }
        }
        .tronSheetHoldsHeight(isPresented)
        .searchable(text: $text, isPresented: $isPresented, placement: .navigationBarDrawer(displayMode: .always), prompt: prompt)
        .searchPresentationToolbarBehavior(.avoidHidingContent)
        .interactiveDismissDisabled(isPresented)
    }

    private func chips(_ scope: Binding<Scope>) -> some View {
        let accent = theme?.accent ?? .tronPrimary
        return ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(scopes) { option in
                    let selected = scope.wrappedValue == option.value
                    Button { scope.wrappedValue = option.value } label: {
                        Text(option.label)
                            .font(TronTypography.sans(size: TronTypography.sizeBodySM, weight: .semibold))
                            .foregroundStyle(selected ? accent : Color.tronTextSecondary)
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
                                        @ViewBuilder results: () -> Results) -> some View {
        modifier(TronSheetSearchModifier<Int, Results>(text: text, isPresented: isPresented, prompt: prompt,
                                                       scope: nil, scopes: [], results: results()))
    }

    func tronSheetSearch<Scope: Hashable, Results: View>(
        text: Binding<String>, isPresented: Binding<Bool>, prompt: String, scope: Binding<Scope>,
        scopes: [TronSheetSearchScope<Scope>], @ViewBuilder results: () -> Results
    ) -> some View {
        modifier(TronSheetSearchModifier(text: text, isPresented: isPresented, prompt: prompt,
                                         scope: scope, scopes: scopes, results: results()))
    }
}
