import SwiftUI

struct BeforeYouInstallStep: View {
    @Bindable var state: WizardState
    @Environment(\.environmentSetup) private var setup

    @State private var probing = false

    var body: some View {
        VStack(alignment: .leading, spacing: BeforeYouInstallStepLayout.contentSpacing) {
            Text("Tron needs two things on this Mac before it can install.")
                .font(TronTypography.wizardBody)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            checkCard(
                ready: state.tailscaleStatus?.isReady,
                headline: tailscaleHeadline,
                detail: tailscaleDetail
            ) {
                switch state.tailscaleStatus {
                case .installedNotSignedIn:
                    Button("Open Tailscale") {
                        NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/Tailscale.app"))
                    }
                    .buttonStyle(.wizardSecondary)
                case .notInstalled:
                    Button("Download") {
                        NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!)
                    }
                    .buttonStyle(.wizardSecondary)
                case .signedIn, .none:
                    EmptyView()
                }
            }

            checkCard(
                ready: state.commandLineToolsReady,
                headline: commandLineToolsHeadline,
                detail: "Apple's free developer tools. Tron uses their git."
            ) {
                if state.commandLineToolsReady == false {
                    Button("Install") {
                        Task { await CommandLineToolsProbe.install() }
                    }
                    .buttonStyle(.wizardSecondary)
                }
            }

            Text("Your iPhone also needs Tailscale, signed in to the same account.")
                .font(TronTypography.wizardBodySmall)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task { await probeUntilReady() }
    }

    private func checkCard<Action: View>(
        ready: Bool?,
        headline: String,
        detail: String,
        @ViewBuilder action: () -> Action
    ) -> some View {
        let actionView = action()
        return WizardInfoCard(verticalPadding: BeforeYouInstallStepLayout.cardVerticalPadding) {
            WizardIconTextRow {
                Image(systemName: ready == true ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                    .font(.title2)
                    .foregroundStyle(ready == true ? .green : .orange)
                    .opacity(ready == nil ? 0.3 : 1)
            } content: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(headline).font(TronTypography.wizardHeadline)
                    Text(detail)
                        .font(TronTypography.wizardBodySmall)
                        .foregroundStyle(.secondary)
                }
            } trailing: {
                if ready == nil && probing {
                    ProgressView().controlSize(.small)
                } else {
                    actionView
                }
            }
        }
    }

    private var tailscaleHeadline: String {
        switch state.tailscaleStatus {
        case .signedIn: return "Tailscale is signed in"
        case .installedNotSignedIn: return "Sign in to Tailscale"
        case .notInstalled: return "Install Tailscale"
        case .none: return "Checking Tailscale…"
        }
    }

    private var tailscaleDetail: String {
        switch state.tailscaleStatus {
        case .signedIn(let ip): return "This Mac is \(ip) on your tailnet."
        case .installedNotSignedIn: return "Open Tailscale and sign in, then come back here."
        case .notInstalled, .none: return "It lets your iPhone reach this Mac privately."
        }
    }

    private var commandLineToolsHeadline: String {
        switch state.commandLineToolsReady {
        case true?: return "Command Line Tools are installed"
        case false?: return "Install Command Line Tools"
        case nil: return "Checking Command Line Tools…"
        }
    }

    @MainActor
    private func probeUntilReady() async {
        while !Task.isCancelled {
            probing = true
            async let tailscale = setup.probeTailscale()
            async let tools = setup.probeCommandLineTools()
            let (tailscaleStatus, toolsReady) = await (tailscale, tools)
            guard !Task.isCancelled else { return }
            probing = false
            state.tailscaleStatus = tailscaleStatus
            state.commandLineToolsReady = toolsReady
            if state.prerequisitesReady { return }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
    }
}

enum BeforeYouInstallStepLayout {
    static let contentSpacing: CGFloat = 14
    static let cardVerticalPadding: CGFloat = 14
}
