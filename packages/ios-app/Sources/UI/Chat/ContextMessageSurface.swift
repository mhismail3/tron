import SwiftUI

struct ContextMessageSurface: ViewModifier {
    let accent: Color
    let isLong: Bool

    @ViewBuilder func body(content: Content) -> some View {
        if isLong {
            content.tronScrollSurface()
        } else {
            content.tronGlassSurface()
        }
    }
}
