import SwiftUI

extension View {
    func tronIdentifierTruncation(_ isIdentifier: Bool) -> some View {
        truncationMode(isIdentifier ? .middle : .tail)
    }
}
