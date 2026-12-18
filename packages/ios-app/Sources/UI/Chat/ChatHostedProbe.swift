#if HOSTED_TEST
import SwiftUI
import TronMobileCore

final class ChatHostedNativeRowMarker: UIView {
    var physicalID = ""
    var semanticID = ""
    var hostIdentity = UUID()
}

struct ChatHostedNativeRowProbe: UIViewRepresentable {
    static let composerID = "hosted-composer"
    let physicalID: String
    let semanticID: String
    let identity: UUID

    func makeUIView(context: Context) -> ChatHostedNativeRowMarker {
        let view = ChatHostedNativeRowMarker()
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        return view
    }

    func updateUIView(_ view: ChatHostedNativeRowMarker, context: Context) {
        view.physicalID = physicalID
        view.semanticID = semanticID
        view.hostIdentity = identity
    }
}
#endif
