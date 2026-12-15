import SwiftUI
import AppKit

struct IOSBetaStep: View {
    @State private var copiedLink = false

    private let qrImage = QRCodeGenerator.makeImage(
        payload: IOSBetaStepContent.testFlightURL?.absoluteString ?? "",
        size: IOSBetaStepLayout.qrSize
    )

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(IOSBetaStepContent.intro)
                .font(TronTypography.wizardBodySmall)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)

            HStack(alignment: .center, spacing: IOSBetaStepLayout.columnSpacing) {
                qrPanel
                infoPanel
            }
            .frame(maxWidth: .infinity, alignment: .center)

            Spacer(minLength: 0)
        }
        .animation(WizardLayout.transitionAnimation, value: copiedLink)
    }

    @ViewBuilder
    private var qrPanel: some View {
        ZStack {
            if let qrImage {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.white)
                    .overlay {
                        Image(nsImage: qrImage)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .padding(8)
                    }
            } else {
                VStack(spacing: 6) {
                    Image(systemName: "qrcode.viewfinder")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(Color.tronEmerald.opacity(0.75))
                    Text("TestFlight link unavailable")
                        .font(TronTypography.wizardCaption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(16)
            }
        }
        .frame(width: IOSBetaStepLayout.qrSize, height: IOSBetaStepLayout.qrSize)
        .wizardGlassCard()
    }

    @ViewBuilder
    private var infoPanel: some View {
        VStack(alignment: .leading, spacing: 10) {
            scanCard

            if let testFlightURL = IOSBetaStepContent.testFlightURL {
                linkCard(testFlightURL)
            }
        }
        .frame(width: IOSBetaStepLayout.infoColumnWidth, alignment: .leading)
    }

    @ViewBuilder
    private var scanCard: some View {
        WizardInfoCard(horizontalPadding: IOSBetaStepLayout.cardHorizontalPadding) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: IOSBetaStepLayout.headerSpacing) {
                    Text(IOSBetaStepContent.scanHeadline)
                        .font(TronTypography.wizardSubheadline)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)

                    Image(systemName: "camera.viewfinder")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(Color.tronEmerald)
                        .frame(
                            width: IOSBetaStepLayout.iconFrameSize,
                            height: IOSBetaStepLayout.iconFrameSize,
                            alignment: .trailing
                        )
                }

                Text(IOSBetaStepContent.scanBody)
                    .font(TronTypography.wizardCaption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private func linkCard(_ testFlightURL: URL) -> some View {
        WizardInfoCard(
            verticalPadding: 0,
            horizontalPadding: IOSBetaStepLayout.cardHorizontalPadding
        ) {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(IOSBetaStepContent.linkLabel)
                        .font(TronTypography.wizardCaption)
                        .foregroundStyle(.secondary)

                    Link(destination: testFlightURL) {
                        Text(IOSBetaStepContent.displayLink(testFlightURL))
                            .font(TronTypography.wizardCodeValue)
                            .foregroundStyle(Color.tronEmerald)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .underline()
                    }
                    .buttonStyle(.plain)
                    .help("Open TestFlight page")
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.top, IOSBetaStepLayout.linkTextTopPadding)
                .padding(.bottom, IOSBetaStepLayout.linkTextBottomPadding)
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    WizardCopyFeedback.copy(testFlightURL.absoluteString, mark: $copiedLink, as: true, clearTo: false)
                } label: {
                    Image(systemName: copiedLink ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Color.tronEmerald)
                        .frame(
                            width: IOSBetaStepLayout.iconFrameSize,
                            height: IOSBetaStepLayout.iconFrameSize
                        )
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.plain)
                .help("Copy TestFlight link")
            }
        }
    }
}

enum IOSBetaStepContent {
    static let testFlightURL = (Bundle.main.object(forInfoDictionaryKey: "TRONTestFlightURL") as? String)
        .flatMap(URL.init(string:))
    static let intro = "Install Tron iOS Beta on your iPhone before pairing. After TestFlight finishes installing Tron, return here and continue."
    static let scanHeadline = "Scan with your iPhone"
    static let scanBody = "Open Camera to scan this invite. If TestFlight is missing, Apple will send you to the App Store first."
    static let linkLabel = "Public TestFlight link"
    static func displayLink(_ url: URL) -> String {
        (url.host() ?? "") + url.path()
    }
}

enum IOSBetaStepLayout {
    static let qrSize: CGFloat = 170
    static let columnSpacing: CGFloat = 20
    static let infoColumnWidth: CGFloat = 218
    static let cardHorizontalPadding = WizardCardLayout.horizontalInset
    static let headerSpacing: CGFloat = 10
    static let iconFrameSize: CGFloat = 28
    static let linkTextTopPadding: CGFloat = 8
    static let linkTextBottomPadding: CGFloat = 6
}
