#if HOSTED_TEST
import SwiftUI
import TronMobileCore

struct HostedWorkerToolFixture: View {
    let surface: String
    @State private var showing = true

    var body: some View {
        Color.clear.tronManagedSheet(isPresented: $showing, identity: "worker-tool-review.\(surface)") {
            if surface == "worker-tools-short" {
                let tools = Self.identityTools
                ToolRunDetailSheet(run: ChatToolRunPresentation(tools: tools), tools: tools).tronSettingsLayout()
            } else if surface == "worker-codemode-display" {
                NavigationStack { ToolDetailSheet(tool: Self.codemodeWithDisplay) }
                    .environment(\.canonicalResourceSessionID, "fixture-chat")
                    .environment(\.displayPresentationHandler) { _ in HostedPresentationProbe.record?("display-direct", "") }
                    .environment(\.toolDisplayHandoff) { id, command in HostedPresentationProbe.record?("display-handoff", "\(id) \(command.route.display.displayId)") }
                    .tronSettingsLayout()
            } else if surface.hasPrefix("worker-thinking") {
                ThinkingTraceDetailSheet(inline: MarkdownPresentation.Inline(source: Self.thought),
                    identity: surface, streaming: false)
            } else {
                NavigationStack {
                    Group {
                        let tool = if surface == "worker-report" { Self.report }
                            else if surface.hasPrefix("worker-ask-user") { Self.completedAskUser(surface) }
                            else if surface == "worker-zoom" { Self.tool("zoom", request: .object(["id": .number(46448), "n": .number(1)]),
                                details: .object(["status": .string("ok")]),
                                content: "46448+0|talk: The light and dark previews are attached for review, and nothing merges until the intended diff is approved.") }
                            else { HostedSixSmallUIFixture.checkin(blocked: true) }
                        ToolDetailSheet(tool: tool)
                            .toolbar { ToolbarItem(placement: .principal) { ToolDetailNavigationTitle(tool: tool) } }
                    }
                    .tronToolDetailNavigationChrome()
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button { showing = false } label: { Image(systemName: "checkmark").tronToolbarAction() }.accessibilityLabel("Done")
                        }
                    }
                }
                .tronTopBlur(.toolDetail).tronPresentation().tronSettingsLayout()
            }
        }
    }

    static var codemodeWithDisplay: ChatToolPresentation {
        let display = try! JSONValue.wire(#"{"schema":"tron.display.v1","displayId":"d1","revision":1,"title":"Chart","altText":"A chart","kind":"markdown","presentation":{"requestedSurface":"sheet","inlineTapAction":"sheet"},"eligibleSurfaces":["sheet","inline"],"fallbackText":"Chart","artifact":{"id":"0b1e2c3d-4f50-4a6b-8c7d-9e0f1a2b3c4d","name":"chart.md","mimeType":"text/markdown","size":12,"kind":"markdown"}}"#)
            .decodeWire(DisplayProjection.decode)
        return ChatToolPresentation(id: "worker-review-codemode", title: "codemode", toolName: "codemode", subtitle: "Completed",
            request: .object(["code": .string("return 1")]), response: nil, content: "1", fallbackContent: nil,
            view: ToolView(schema: .tronToolviewV1, source: .template, body: [.code(title: "Script", text: "return 1"), .display(display: display)]),
            error: false, startedAt: "2026-10-24T09:00:00Z", completedAt: "2026-10-24T09:00:01Z", durationMs: 1000, lastProgressAt: nil, progressSequence: nil)
    }

    static let thought = "The user wants the sheet to fit its content. I should measure the scroll content, not the sheet, so the height cannot feed back into itself."

    static func completedAskUser(_ surface: String) -> ChatToolPresentation {
        let long = surface.hasSuffix("-long")
        var pages = [("Which layout should the sheet use?", long ? Array(repeating: "A long context makes this page taller than the screen.", count: 40).joined(separator: " ") : "The sheet should size to its content.", ["Fitted", "Large", "Medium"])]
        if surface.hasSuffix("-pages") {
            pages.append(("Which proof should land with it?", Array(repeating: "The second page carries a longer context so it is taller than the first.", count: 4).joined(separator: " "), ["View test", "Device build", "Both", "Neither"]))
        }
        let questions: [JSONValue] = pages.map { text, context, labels in
            .object(["header": .string(String(text.prefix(12))), "question": .string(text), "context": .string(context),
                     "options": .array(labels.map { .object(["label": .string($0), "description": .string("Use \($0.lowercased()) for this change.")]) })])
        }
        let answers = Dictionary(uniqueKeysWithValues: pages.map { ($0.0, JSONValue.object(["selected": .array([.string($0.2[0])])])) })
        return tool("ask_user", details: .object(["questions": .array(questions), "answers": .object(answers), "cancelled": .bool(false)]))
    }

    static let identityTools = [report, HostedSixSmallUIFixture.checkin(blocked: true)]

    static let report = tool("report", request: .object([
        "resultId": .string("worker-result"), "outcome": .string("final"),
        "text": .string("## Tool sheets ready\n\nReport and check-in now use **shared components** and the selected primary theme.\n\nReview [issue #1955](https://example.org/issues/1955) before landing."),
        "evidence": .array([.string("**Visual proof:** light and dark simulator captures."), .string("Commit `abc1234` · focused UI verification pending approval.")])
    ]), details: .object(["entryId": .string("5dee638b")]), content: "Task report sealed.")


    static func tool(_ name: String, request: JSONValue = .object([:]), details: JSONValue = .object([:]), content: String = "Completed") -> ChatToolPresentation {
        ChatToolPresentation(id: "worker-review-\(name)", title: name, toolName: name, subtitle: "Completed", request: request, response: details, content: content, fallbackContent: nil, details: details, error: false, startedAt: "2026-10-24T09:00:00Z", completedAt: "2026-10-24T09:00:01Z", durationMs: 1000, lastProgressAt: nil, progressSequence: nil)
    }
}
#endif
