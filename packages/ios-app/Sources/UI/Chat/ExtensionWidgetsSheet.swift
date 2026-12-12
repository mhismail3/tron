import SwiftUI
import TronMobileCore

struct SessionActivitySheet: View {
    let extensionContent: ExtensionRetainedContent
    let omittedExtensionContentCount: Int
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if extensionContent.isEmpty {
                        TronGlassCard {
                            TronPlaceholderState(
                                title: "No activity",
                                detail: "Retained extension content appears here.",
                                icon: "square.on.square.dashed",
                                accent: .tronAccent
                            )
                        }
                    } else {
                        retainedContent
                    }
                }
                .tronSheetContentInsets()
            }
            .tronScrollEdgeChrome()
            .tronNavigationTitle("Activity", accent: .tronAccent)
            .toolbar { doneToolbar }
        }
        .tronTopBlur(.sheet)
        .tronSettingsVisualTheme(accent: .tronAccent)
        .tronPresentation()
        .accessibilityIdentifier("session-activity-sheet")
    }

    @ViewBuilder
    private var retainedContent: some View {
        Group {
            if omittedExtensionContentCount > 0 {
                ExtensionContentNotice(
                    text: "Some extension content is not shown on this device yet."
                )
            }
            ForEach(extensionContent.producers, id: \.self) { producer in
                ActivitySectionHeader(title: producer)
                ForEach(extensionContent.entries(forProducer: producer)) { entry in
                    ExtensionContentEntryCard(entry: entry)
                }
            }
        }
    }

    @ToolbarContentBuilder
    private var doneToolbar: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) {
            Button { dismiss() } label: {
                Image(systemName: "checkmark")
                    .font(TronTypography.buttonSM)
                    .tronToolbarAction(accent: .tronAccent)
            }
            .accessibilityLabel("Done")
        }
    }
}

private struct ActivitySectionHeader: View {
    let title: String

    var body: some View {
        Text(title)
            .tronSectionHeading()
            .foregroundStyle(Color.tronPrimary)
            .padding(.top, 4)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct ExtensionContentEntryCard: View {
    let entry: ExtensionRetainedContent.Entry

    var body: some View {
        TronGlassCard(cornerRadius: 14) {
            entryContent
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
        }
    }

    @ViewBuilder
    private var entryContent: some View {
        switch entry.style {
        case .text(let lines):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(TronTypography.bodySM)
                        .foregroundStyle(Color.tronPrimary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .accessibilityElement(children: .combine)
        case .frame(let frame):
            ExtensionFrameView(frame: frame)
        case .status(let text):
            Text(text)
                .font(TronTypography.bodySM)
                .foregroundStyle(Color.tronPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
        }
    }
}

private struct ExtensionContentNotice: View {
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "info.circle")
                .font(TronTypography.caption)
                .foregroundStyle(Color.tronAccent)
            Text(text)
                .font(TronTypography.settingsRowSubtext)
                .foregroundStyle(Color.tronPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.bottom, 2)
        .accessibilityElement(children: .combine)
    }
}
