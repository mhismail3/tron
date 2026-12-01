#if HOSTED_TEST
import SwiftUI
import TronMobileCore

struct HostedWorkerToolFixture: View {
    let surface: String
    @State private var showing = true

    var body: some View {
        Color.clear.tronManagedSheet(isPresented: $showing, identity: "worker-tool-review.\(surface)") {
            if surface == "worker-identities" || surface == "worker-tools-short" {
                let tools = surface == "worker-identities" ? Self.identityTools : Array(Self.identityTools.prefix(2))
                ToolRunDetailSheet(run: ChatToolRunPresentation(tools: tools), tools: tools).tronSettingsLayout()
            } else if surface.hasPrefix("worker-thinking") {
                ThinkingTraceDetailSheet(inline: MarkdownPresentation.Inline(source: Self.thought),
                    identity: surface, streaming: false)
            } else {
                NavigationStack {
                    Group {
                        if surface == "worker-chips" {
                            ScrollView {
                                VStack(alignment: .leading, spacing: 18) {
                                    Text("Worker progress").font(TronTypography.headline)
                                    Text("The shared tool sheets are ready for review.").font(TronTypography.bodySM)
                                    ForEach(Self.tools.prefix(2)) { tool in ToolCard(data: tool) }
                                    ToolActivityChip(run: ChatToolRunPresentation(tools: Self.tools), action: {})
                                }.padding(16)
                            }.tronNavigationTitle("Transcript")
                        } else {
                            let tool = if surface == "worker-report" { Self.reportForReview }
                                else if surface == "worker-task-list" { Self.taskList }
                                else if surface.hasPrefix("worker-ask-user") { Self.completedAskUser(surface) }
                                else { HostedSixSmallUIFixture.checkin(blocked: true) }
                            ToolDetailSheet(tool: tool)
                                .toolbar { ToolbarItem(placement: .principal) { ToolDetailNavigationTitle(tool: tool) } }
                        }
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

    static let thought = "The user wants the sheet to fit its content. I should measure the scroll content, not the sheet, so the height cannot feed back into itself."

    static var reportForReview: ChatToolPresentation {
        let args = HostedLaunch.arguments
        guard let index = args.firstIndex(of: "-worker-report-outcome"), args.indices.contains(index + 1) else { return report }
        var request = report.request!.objectValue!
        request["outcome"] = .string(args[index + 1])
        return tool("report", request: .object(request), details: report.details!, content: report.content)
    }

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

    static let identityTools = [report, tool("checkin", request: HostedSixSmallUIFixture.checkin(blocked: true).request!, details: HostedSixSmallUIFixture.checkin(blocked: true).details!)] + ["subagent", "settings", "knowledge", "mcp__wordcraft__preview_document", "extension_preview_document", "previewDocument"].map { tool($0) }

    static let report = tool("report", request: .object([
        "resultId": .string("worker-result"), "outcome": .string("final"),
        "text": .string("## Tool sheets ready\n\nReport and check-in now use **shared components** and the selected primary theme.\n\nReview [issue #1955](https://example.org/issues/1955) before landing."),
        "evidence": .array([.string("**Visual proof:** light and dark simulator captures."), .string("Commit `abc1234` · focused UI verification pending approval.")])
    ]), details: .object(["entryId": .string("5dee638b")]), content: "Task report sealed.")

    static var taskList: ChatToolPresentation {
        func task(_ id: String, _ title: String, _ state: String, _ outcome: String?, _ step: String, _ done: String, _ next: String, minutes: Double) -> JSONValue {
            let at = JSONValue.string(GatewayTimestamp.string(from: .now.addingTimeInterval(-minutes * 60)))
            var fields: [String: JSONValue] = ["taskId": .string(id), "title": .string(title), "state": .string(state), "updatedAt": at,
                "checkins": .array([.object(["step": .string(step), "done": .string(done), "next": .string(next), "at": at])])]
            if let outcome { fields["outcome"] = .string(outcome) }
            return .object(fields)
        }
        return tool("task", request: .object(["action": .string("list")]), details: .object([
            "tasks": .array([
                task("tron-ios-chat-swipe-sheets-polish-20261130-1", "iOS chat swipe sheets polish: unify the dismiss gesture across every managed sheet", "running", nil,
                     "ViewTests on the mini", "Unified the drag owner", "Rerun the sheet suite", minutes: 12),
                task("tron-ios-lipread-poc-20261130-1", "Lip-reading proof of concept with on-device video capture", "running", nil,
                     "Camera capture", "Frames stream at 30 fps", "Wire the model", minutes: 41),
                task("tron-gateway-retry-receipts-20261129-2", "Gateway retry receipts survive restart", "settled", "final",
                     "Landed", "Gate green in 54 s", "None", minutes: 65),
            ]),
            "counts": .object(["active": .number(2), "finished": .number(1)]), "more": .bool(false),
        ]))
    }

    static let tools: [ChatToolPresentation] = [report, HostedSixSmallUIFixture.checkin(blocked: true)] + ["ask_user", "notify", "zoom", "date", "memory_search", "delegate", "task", "profile", "web_search", "session_read", "read_file", "extension_preview_document"].map { tool($0) }

    static func tool(_ name: String, request: JSONValue = .object([:]), details: JSONValue = .object([:]), content: String = "Completed") -> ChatToolPresentation {
        ChatToolPresentation(id: "worker-review-\(name)", title: name, toolName: name, subtitle: "Completed", request: request, response: details, content: content, fallbackContent: nil, details: details, error: false, startedAt: "2026-10-24T09:00:00Z", completedAt: "2026-10-24T09:00:01Z", durationMs: 1000, lastProgressAt: nil, progressSequence: nil)
    }
}
#endif
