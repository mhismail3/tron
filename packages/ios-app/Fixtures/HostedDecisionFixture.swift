#if HOSTED_TEST
import Foundation
import UIKit
import TronMobileCore

struct HostedDecisionFixture {
    static var enabled: Bool { HostedLaunch.arguments.contains("-home-decisions") || empty }
    private static var empty: Bool { HostedLaunch.arguments.contains("-home-decisions-empty") }
    private var items: [Decision] = Self.empty ? [] : Self.seed
    private var revision = 1

    mutating func handle(_ method: String, _ params: [String: JSONValue]) -> (JSONValue?, JSONValue?) {
        switch method {
        case "decision.list":
            let open = items.filter { $0.state == .open }.sorted { $0.createdAt < $1.createdAt }
            let rows = params["state"]?.stringValue == "history" ? items.filter { $0.state != .open } : open
            return (Self.wire(DecisionListPage(items: rows, openCount: open.count, countsByCategory: WireMap([]), revision: revision).encode()), nil)
        case "decision.get":
            guard let item = items.first(where: { $0.id == params["id"]?.stringValue }) else { return (nil, Self.refusal("not_found")) }
            return (Self.wire(item.encode()), nil)
        case "decision.context":
            guard let item = items.first(where: { $0.id == params["id"]?.stringValue }) else { return (nil, Self.refusal("not_found")) }
            let resolved = item.sources.isEmpty ? [] : [
                DecisionResolvedSource(label: "Worker check-in · 3 h ago", kind: "checkin", excerpt: "step: Highlight style · done: both variants behind one flag · next: waitFor decision", openTarget: "tron://task/ios-annotate"),
                DecisionResolvedSource(label: "Commit 600b0e95e5", kind: "commit", excerpt: "600b0e9 fix(ios): toggle UIKit text interaction on any hit", openTarget: "https://github.com/example/tron/commit/600b0e95e5"),
                DecisionResolvedSource(label: "ChatSelectionViewTests", kind: "log", unavailable: "the log was cleaned up"),
            ]
            let history = item.pattern == "highlight-style" ? [DecisionPatternAnswer(id: "dc-old", title: "Composer placeholder copy", optionLabel: "Message Home", tookRecommended: false, text: "shorter", at: "2026-12-02T18:00:00Z")]
                : item.pattern == "land-reviewed" ? [DecisionPatternAnswer(id: "dc-aaaaaaaa-0000-0000-0000-000000000004", title: "Land chrome MV3 operator (#2722)", optionLabel: "Land it", tookRecommended: false, at: "2026-12-02T10:38:00Z", reversed: true)].filter { $0.id != item.id } : []
            let reversal = item.reversed == nil ? [] : [DecisionResolvedSource(label: "Revert commit 9d1c2e7f40", kind: "commit", excerpt: "9d1c2e7 Revert \"Land chrome MV3 operator\"", openTarget: "https://github.com/example/tron/commit/9d1c2e7f40")]
            return (Self.wire(DecisionContext(id: item.id, summary: item.summary, options: item.options, sources: resolved, history: history, reversalSources: reversal).encode()), nil)
        case "decision.evidence":
            guard let item = items.first(where: { $0.id == params["id"]?.stringValue }), item.id != Self.oversizedEvidenceID else {
                return (nil, .object(["code": .string("response_too_large"), "message": .string("This response is too large for the mobile connection."), "retryable": .bool(false)]))
            }
            let name = params["name"]?.stringValue ?? ""
            if name.hasSuffix(".mp4") {
                let offset = params["offset"]?.intValue ?? 0
                let video = name == "4.mp4" ? Self.portraitMP4 : Self.evidenceMP4
                let chunk = video.subdata(in: offset..<min(video.count, offset + 1_024))
                return (Self.wire(DecisionEvidenceFile(name: name, mimeType: "video/mp4", data: chunk.base64EncodedString()).encode()), nil)
            }
            return (Self.wire(DecisionEvidenceFile(name: name, mimeType: "image/png", data: Self.evidencePNG(name)).encode()), nil)
        case "decision.metrics":
            let row = DecisionMetricsRow(key: "land", posted: 123, answered: 110, expired: 2, withdrawn: 3, tookRecommended: 83, overridden: 20, freeText: 9,
                medianAnswerMs: .nonNull(2_820_000), p90AnswerMs: .nonNull(9_000_000), blockedMs: 24_480_000, reversed: 2, missed: 1)
            return (Self.wire(DecisionMetrics(from: "2026-11-03T00:00:00Z", to: "2026-12-03T00:00:00Z", categories: [row], patterns: [row], days: [row]).encode()), nil)
        case "decision.answer":
            guard let index = items.firstIndex(where: { $0.id == params["id"]?.stringValue }), items[index].state == .open,
                  params["revision"]?.intValue == items[index].revision else { return (nil, Self.refusal("conflict")) }
            items[index].state = .answered
            items[index].waitingTask = nil
            items[index].revision += 1
            items[index].closedAt = "2026-12-03T21:40:00Z"
            items[index].answer = DecisionAnswer(optionId: params["optionId"]?.stringValue, text: params["text"]?.stringValue, by: .maintainer,
                at: "2026-12-03T21:40:00Z", commandId: params["commandId"]?.stringValue ?? "", deviceId: "fixture")
            items[index].delivery = DecisionDelivery(state: .delivered, at: "2026-12-03T21:40:01Z")
            revision += 1
            return (Self.wire(DecisionAnswerReceipt(state: .answered, revision: items[index].revision).encode()), nil)
        default:
            return (nil, Self.refusal("not_found"))
        }
    }

    private static func wire(_ encoded: String) -> JSONValue { try! JSONValue.wire(encoded) }
    private static func refusal(_ code: String) -> JSONValue {
        .object(["code": .string(code), "message": .string("Decision fixture refused"), "retryable": .bool(false)])
    }

    static let inlineID = "dc-11111111-2222-3333-4444-555555555555"
    static let oversizedEvidenceID = "dc-aaaaaaaa-0000-0000-0000-000000000002"

    private static let evidenceMP4 = Data(base64Encoded: "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAOebW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAC7gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAsh0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAC7gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAUAAAADIAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAu4AAAAAAABAAAAAAJAbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAeABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAAB621pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAatzdGJsAAAAu3N0c2QAAAAAAAAAAQAAAKthdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAUAAyABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAMWF2Y0MBQsAL/+EAGWdCwAvZAUG/lwEQAAADABAAAAMBQPFCpIABAAVoy4CUsgAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAyYAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAeAAAEAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAeAAAAAQAAAIxzdHN6AAAAAAAAAAAAAAAeAAADegAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAALAAAAFHN0Y28AAAAAAAAAAQAAA84AAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYyLjEyLjEwMAAAAAhmcmVlAAAEwW1kYXQAAAJxBgX//23cRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9NiBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0xMCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MzUuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAQFliIQP8RigACDnHAAEDaOAAIJMnJycnJycnJycnJycnJycnJycnXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXNigACUBHAAEDmOAAII1rjw//CIcEFsQk0w7XXXXXXXXXXXXXXXXT109PXXXXXXXXXXXXXXXXh/AMA4RDggtiEm1/Dj/kTDtddddddddddddddddLS0tdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddeAAAAAdBmjgf4BBYAAAAB0GaVAf4BBYAAAAHQZpgP8AgsAAAAAdBmoA/wCCwAAAAB0GaoD/AILAAAAAHQZrAP8AgsAAAAAdBmuA/wCCwAAAAB0GbAD/AILAAAAAHQZsgP8AgsAAAAAdBm0A/wCCwAAAAB0GbYD/AILAAAAAHQZuAP8AgsAAAAAdBm6A/wCCwAAAAB0GbwD/AILAAAAAHQZvgP8AgsAAAAAdBmgA/wCCwAAAAB0GaID/AILAAAAAHQZpAP8AgsAAAAAdBmmA/wCCwAAAAB0GagD/AILAAAAAHQZqgP8AgsAAAAAdBmsA/wCCwAAAAB0Ga4D/AILAAAAAHQZsAP8AgsAAAAAdBmyA/wCCwAAAAB0GbQD/AILAAAAAHQZtgP8AgsAAAAAdBm4A7wCCwAAAAB0GboDfAILA=")!

    private static let portraitMP4 = Data(base64Encoded: "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMqbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnl0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAJAAAAE4AAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAAAAHxbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAUABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABnG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVxzdGJsAAAAvHN0c2QAAAAAAAAAAQAAAKxhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAJABOABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAMmF2Y0MBQsAL/+EAGWdCwAvZAkKflwEQAAADABAAAAMAoPFCpIABAAZoy4BNLIAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAARXAAAAAAAAAAYc3R0cwAAAAAAAAABAAAACgAACAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAACgAAAAEAAAA8c3RzegAAAAAAAAAAAAAACgAAA9oAAAAiAAAADgAAAAsAAAALAAAACwAAAAsAAAALAAAACwAAAAsAAAAUc3RjbwAAAAAAAAABAAADWgAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAACGlsc3QAAAAIZnJlZQAABF9tZGF0AAACcAYF//9s3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEwIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTUwIGtleWludF9taW49NSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9NDUuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAWJliIQEfEYoAAgLxwABAYjgAFojvEdojvEdojvEdojvEdpu83abvN2m7zdpu83abvN2//gPgtBBFA8DmMqxfrOhVKmtra2v/j4cFQteK+5mCG03eZgqpZoKxQMdj51tOt51tOt6eZ7zdqeZ7Td5u03ebtTzPabvTzPebtN3m7Td6eZ7zduEMA/0CoPAZmdDXHJn29ra2traxagAQvd3fZEx3v5mH7Td665u9dc3euubtXXXXS110s3euuunrrrrm7V1zd666665u9dddddddc3auuunrrrrm7//+OC0PcUDCQWO4EKNm7UWgRn2tra2trFqABEfqv6wraeBNEr9q9MPzdopgqr3v80Ff9E0tLSxTBVXzX0wVzd6eia6666enm7cIYB/oFQeCg8dAmRO3ai4GZ/7W1tbW1i1AAhe7u+wlNMCGNH7V/0w/N3rrm711zd665u1ddddLXXXN3rrrp66668AAAAeQZo4CPh6GAxIMW8ot7yH5Rb2z+dc/n4uMwJERgugAAAACkGaVAI+Ah8IYLoAAAAHQZpgEfAWsAAAAAdBmoAR8BawAAAAB0GaoBHwFrAAAAAHQZrAEfAWsAAAAAdBmuAR8BawAAAAB0GbABDwFrAAAAAHQZsgP8BawA==")!

    private static func evidencePNG(_ name: String) -> String {
        let size = name == "1.png" ? CGSize(width: 800, height: 74) : name == "2.png" ? CGSize(width: 300, height: 650) : CGSize(width: 480, height: 300)
        let image = UIGraphicsImageRenderer(size: size).image { context in
            (name == "1.png" ? UIColor.systemTeal : UIColor.systemOrange).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor.white.withAlphaComponent(0.85).setFill()
            for column in 0..<Int(size.width / 80) { context.fill(CGRect(x: 16 + CGFloat(column) * 80, y: 16, width: 56, height: size.height - 32)) }
        }
        return image.pngData()!.base64EncodedString()
    }

    private static let seed: [Decision] = [
        Decision(id: "dc-aaaaaaaa-0000-0000-0000-000000000001", revision: 1, key: "taste:highlight", kind: .choice, audience: .maintainer, category: .taste,
            pattern: "highlight-style", title: "Selection highlight style for annotations", question: "Which highlight marks annotated text in chat?",
            context: "Both styles are built and pass. The fill reads as selection; the underline reads as a link at small sizes.",
            evidence: [.text(text: "ChatSelectionViewTests · 2 flags · green")],
            options: [DecisionOption(id: "fill", label: "A · tinted fill", consequence: "Matches the iOS selection colour; most legible.",
                          detail: DecisionOptionDetail(effect: "Annotated text gets the selection tint.", reversible: "Yes, one flag", cost: "None")),
                      DecisionOption(id: "underline", label: "B · underline", consequence: "Quieter; can be confused with links.")],
            recommended: "fill", why: "Most legible at every size", blocks: DecisionBlocks(text: "Worker parked on this · 3 h blocked", taskId: "ios-annotate"),
            summary: "The annotate worker built both highlight styles behind one flag and parked 3 h ago on this taste call. Both pass the chat selection tests; only the look differs.",
            steps: [DecisionStep(text: "Install the build that carries both styles", command: "scripts/tron-ios-device share --ref 600b0e95e5"),
                    DecisionStep(text: "Switch between them on the phone", command: "xcrun devicectl device process launch --device iPhone com.example.tron --highlight-style underline"),
                    DecisionStep(text: "Check the fill marks annotated text in a chat")],
            sources: [.checkin(taskId: "ios-annotate", checkinId: "c1", label: "Worker check-in"), .commit(repo: "/w", sha: "600b0e95e5", label: "Commit 600b0e95e5"),
                      .log(path: "/w/t.log", fromLine: 1, toLine: 4, label: "ChatSelectionViewTests")],
            poster: DecisionPoster(sessionId: "worker-annotate", taskId: "ios-annotate", toolCallId: "call-1"), state: .open, createdAt: "2026-12-03T21:30:00Z",
            waitingTask: DecisionWaitingTask(taskId: "ios-annotate", title: "Annotation highlight", since: "2026-12-03T21:35:00Z")),
        Decision(id: "dc-aaaaaaaa-0000-0000-0000-000000000002", revision: 1, key: "land:decision-center", kind: .choice, audience: .maintainer, category: .land,
            pattern: "land-reviewed", title: "Land the Decision Center slices", question: "Merge feat/decision-center as one lockstep set now?",
            context: "All slices are reviewed and the gate is green in 33 s. The Replace tap runs decisions-v1 once.",
            evidence: [.image(name: "1.png", mimeType: "image/png", bytes: 2_077_040), .video(name: "2.mp4", mimeType: "video/mp4", bytes: 2_183)], options: [DecisionOption(id: "land", label: "Land it", consequence: "Merges through the gate; Replace follows."),
                                    DecisionOption(id: "wait", label: "Wait", consequence: "Keeps the branch parked.")],
            recommended: "land", why: "Green, reviewed and reversible", blocks: DecisionBlocks(text: "The Replace checkpoint"),
            sources: [.issue(repo: "example/tron", number: 2800, label: "Issue #2800")],
            poster: DecisionPoster(sessionId: "worker-dc", taskId: "decision-center", toolCallId: "call-2"), state: .open, createdAt: "2026-12-03T21:10:00Z",
            waitingTask: DecisionWaitingTask(taskId: "decision-center", title: "Decision Center S10 lockstep landing checkpoint", since: "2026-12-03T21:12:00Z")),
        Decision(id: inlineID, revision: 1, key: "scope:split", kind: .choice, audience: .maintainer, category: .scope,
            pattern: "scope-split", title: "Split gate-speed work into two issues?", question: "One issue for the protocol step and one for the wire step?",
            context: "Each half lands alone and the gate stays under 60 s either way.",
            evidence: [.text(text: "X centre 357.3 pt, Done 357.5 pt\nRapid 4x toggle, keyboard swipe: settled"),
                       .image(name: "1.png", mimeType: "image/png", bytes: 40_000), .image(name: "2.png", mimeType: "image/png", bytes: 40_000),
                       .video(name: "3.mp4", mimeType: "video/mp4", bytes: evidenceMP4.count), .video(name: "4.mp4", mimeType: "video/mp4", bytes: portraitMP4.count)],
            options: [DecisionOption(id: "split", label: "Split", consequence: "Two smaller reviews."), DecisionOption(id: "keep", label: "Keep one", consequence: "One landing.")],
            recommended: "split", why: "Smaller reviews", blocks: DecisionBlocks(text: "The gate-speed task"),
            summary: "One state and one spring drive everything; a wide frame strip, a tall screen recording and two videos are attached.",
            sources: [.commit(repo: "/w", sha: "600b0e95e5", label: "Commit 600b0e95e5")],
            poster: DecisionPoster(sessionId: "home-session", toolCallId: "home-decision-call"), state: .open, createdAt: "2026-12-03T21:00:00Z"),
        Decision(id: "dc-aaaaaaaa-0000-0000-0000-000000000004", revision: 2, key: "land:chrome", kind: .choice, audience: .maintainer, category: .land,
            pattern: "land-reviewed", title: "Land chrome MV3 operator (#2722)", question: "Land it?", context: "Green and reviewed.", evidence: [],
            options: [DecisionOption(id: "land", label: "Land it", consequence: "Merges."), DecisionOption(id: "wait", label: "Wait", consequence: "Parks.")],
            recommended: "land", why: "Green", blocks: DecisionBlocks(text: "Nothing"), sources: [],
            poster: DecisionPoster(sessionId: "w", taskId: "chrome", toolCallId: "c"), state: .answered, createdAt: "2026-12-02T10:00:00Z",
            answer: DecisionAnswer(optionId: "land", by: .maintainer, at: "2026-12-02T10:38:00Z", commandId: "x"),
            delivery: DecisionDelivery(state: .delivered, at: "2026-12-02T10:38:01Z"), closedAt: "2026-12-02T10:38:00Z",
            reversed: DecisionReversal(at: "2026-12-03T09:12:00Z", reason: "The maintainer reverted it after the phone check failed.", sources: [.commit(repo: "/w", sha: "9d1c2e7f40", label: "Revert commit 9d1c2e7f40")])),
        Decision(id: "dc-3a6c1627", revision: 2, key: "taste:typed-event-cards", kind: .choice, audience: .maintainer, category: .taste,
            pattern: "one-off", title: "Typed event cards", question: "Replace the generic event pills and raw sheets with typed ones?",
            context: "Every inbound kind gets its own icon, tone and formatted sheet.", evidence: [],
            options: [DecisionOption(id: "build", label: "Build, show simulator previews first", consequence: "Light and dark previews of every kind before merge."),
                      DecisionOption(id: "skip", label: "Keep the generic pills", consequence: "Nothing changes.")],
            recommended: "build", why: "Typed sheets read faster than raw text", blocks: DecisionBlocks(text: "The typed event cards task"), sources: [],
            poster: DecisionPoster(sessionId: "home-session", toolCallId: "home-typed-cards"), state: .answered, createdAt: "2026-12-05T04:50:00Z",
            answer: DecisionAnswer(optionId: "build", text: "Light and dark, every kind.", by: .maintainer, at: "2026-12-05T05:01:00Z", commandId: "typed-cards"),
            delivery: DecisionDelivery(state: .delivered, at: "2026-12-05T05:01:01Z"), closedAt: "2026-12-05T05:01:00Z"),
    ]

    static var inlineTranscript: [TranscriptItem] {
        let json = #"""
        [{"id":"decision-call","parentId":null,"presentationId":"decision-call","timestamp":"2026-12-03T21:00:00Z","kind":"message","role":"assistant",
          "content":[{"id":"decision-intro","ordinal":0,"type":"text","text":"I put the split to you as a decision and kept working."},
                     {"id":"decision-call-part","ordinal":1,"type":"toolCall","toolCallId":"home-decision-call","name":"decision","arguments":{"action":"post","key":"scope:split"}}]},
         {"id":"decision-result","parentId":"decision-call","presentationId":"decision-result","timestamp":"2026-12-03T21:00:01Z","kind":"message","role":"toolResult",
          "content":[{"id":"decision-result-text","ordinal":0,"type":"text","text":"posted"}],"toolCallId":"home-decision-call","toolName":"decision","toolLabel":"Decision","isError":false,
          "durationMs":12,"details":{"id":"dc-11111111-2222-3333-4444-555555555555","revision":1,"state":"open","existing":false,"recentAnswers":[]}}]
        """#
        return try! JSONValue.wire(json).arrayValue!.map { try $0.decodeWire(TranscriptItem.decode) }
    }
}
#endif
