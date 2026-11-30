import Foundation

package enum ExtensionInteractionResponsePolicy {
    package static let maximumResponseBytes = 192 * 1_024
    package static let maximumOtherBytes = 32 * 1_024

    package static func primitiveTextError(_ text: String) -> String? {
        text.utf8.count <= maximumResponseBytes ? nil : "Response is too large (maximum 192 KiB)."
    }

    package static func formError(_ answer: ExtensionFormAnswer, descriptor: ExtensionFormDescriptor) -> String? {
        guard answer.version == 1, answer.answers.count == descriptor.questions.count else {
            return "Every question needs an answer."
        }
        let byQuestion = Dictionary(grouping: answer.answers, by: \.questionId)
        guard byQuestion.count == descriptor.questions.count,
              descriptor.questions.allSatisfy({ byQuestion[$0.id]?.count == 1 }) else {
            return "The answer does not match this form."
        }
        for question in descriptor.questions {
            guard let value = byQuestion[question.id]?.first else { return "Every question needs an answer." }
            let allowed = Set(question.options.map(\.id))
            guard Set(value.optionIds).count == value.optionIds.count,
                  value.optionIds.allSatisfy(allowed.contains),
                  question.multiSelect || value.optionIds.count <= 1,
                  question.multiSelect || value.optionIds.isEmpty || value.other == nil else {
                return "Choose an answer for every question."
            }
            if let other = value.other {
                guard question.allowOther,
                      !other.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return "Choose an answer for every question."
                }
                if other.utf8.count > maximumOtherBytes {
                    return "An Other response is too large (maximum 32 KiB)."
                }
                if containsUnsafeControl(other, preservingNewlines: true) {
                    return "An Other response contains unsupported control characters."
                }
            }
            if value.optionIds.isEmpty && value.other == nil {
                return "Choose an answer for every question."
            }
        }
        guard let encoded = try? JSONEncoder.gateway.encode(answer), encoded.count <= maximumResponseBytes else {
            return "The answer is too large (maximum 192 KiB)."
        }
        return nil
    }

    private static func containsUnsafeControl(_ value: String, preservingNewlines: Bool) -> Bool {
        value.unicodeScalars.contains { scalar in
            let code = scalar.value
            if code == 0x0a || code == 0x0d { return !preservingNewlines }
            return code < 0x20 || (0x7f...0x9f).contains(code)
        }
    }
}

package enum ExtensionProviderKind: String, Codable, Hashable, Sendable {
    case subagent, `extension`, unknown
    package init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

package enum ExtensionPresentationPolicy {
    static let maximumSurfaces = 64
    private static let maximumLeaseIDBytes = 512
    private static let maximumSafeRevision = 9_007_199_254_740_991
    static let maximumColumns = 160
    package static let maximumLines = 120
    static let maximumRuns = 4_096
    static let maximumFrameBytes = 256 * 1_024
    static let maximumPresentationBytes = 700 * 1_024

    package static func admit(_ state: ExtensionPresentationState) -> Bool {
        guard state.version == 3,
              !state.hostEpoch.isEmpty,
              state.revision >= 0, state.revision <= maximumSafeRevision,
              state.surfaces.count <= maximumSurfaces,
              Set(state.surfaces.map(\.id)).count == state.surfaces.count,
              state.pendingInteractions.count <= 8,
              Set(state.pendingInteractions.map(\.id)).count == state.pendingInteractions.count,
              state.pendingInteractions.allSatisfy({ admit($0, hostEpoch: state.hostEpoch, maximumRevision: state.revision) }),
              state.capabilities.count <= 128, state.diagnostics.count <= 64,
              state.capabilities.allSatisfy({ boundedSafe($0, 512) }),
              state.diagnostics.allSatisfy({ boundedSafe($0.code, 512) && boundedSafe($0.message, 32 * 1_024, newlines: true) }),
              admit(state.semanticState),
              (state.projection?.omitted.count ?? 0) <= 16,
              state.projection?.omittedSurfaces.map({ omitted in
                  omitted.count <= maximumSurfaces && Set(omitted.map(\.id)).count == omitted.count
                    && omitted.allSatisfy({ boundedSafe($0.id, 512) && $0.revision > 0 })
              }) ?? true,
              state.surfaces.allSatisfy(admit),
              state.inputLease.map({ lease in
                  admit(lease)
                    && (state.surfaces.contains(where: { $0.id == lease.surfaceId && $0.revision == lease.surfaceRevision })
                      || state.projection?.omittedSurfaces?.contains(where: { $0.id == lease.surfaceId && $0.revision == lease.surfaceRevision }) == true)
              }) ?? true,
              let data = try? JSONEncoder.gateway.encode(state),
              data.count <= maximumPresentationBytes else { return false }
        return true
    }

    package static func admit(_ mutation: ExtensionPresentationMutation) -> Bool {
        guard mutation.version == 3, !mutation.hostEpoch.isEmpty,
              mutation.revision > 0, mutation.revision <= maximumSafeRevision,
              (mutation.surfaceUpserts ?? []).count <= maximumSurfaces,
              (mutation.surfaceUpserts ?? []).allSatisfy(admit),
              (mutation.surfaceRemovals ?? []).count <= maximumSurfaces,
              (mutation.surfaceRemovals ?? []).allSatisfy({ !$0.isEmpty }),
              (mutation.capabilities ?? []).count <= 128, (mutation.diagnostics ?? []).count <= 64,
              (mutation.semantic?.statuses ?? [:]).count <= 32, (mutation.semantic?.widgets ?? []).count <= 24,
              (mutation.semantic?.widgets ?? []).allSatisfy({ $0.lines.count <= 12 }),
              (mutation.semantic?.working?.indicator?.frames.count ?? 0) <= 32,
              Set((mutation.surfaceUpserts ?? []).map(\.id)).count == (mutation.surfaceUpserts ?? []).count,
              Set(mutation.surfaceRemovals ?? []).count == (mutation.surfaceRemovals ?? []).count,
              mutation.inputLease.map({ value in
                  value == .null || ((try? value.decode(ExtensionInputLease.self)).map(admit) ?? false)
              }) ?? true else { return false }
        if let semantic = mutation.semantic,
           semantic.statusOwners?.count ?? 0 > 32
            || semantic.statusOwners?.allSatisfy({ !$0.key.isEmpty && admit($0.value) }) == false { return false }
        if let interactionList = mutation.interactionList,
           (interactionList.count > 8 || !interactionList.allSatisfy({ admit($0, hostEpoch: mutation.hostEpoch, maximumRevision: mutation.revision) })) { return false }
        return true
    }

    private static func admit(_ lease: ExtensionInputLease) -> Bool {
        !lease.id.isEmpty && boundedSafe(lease.id, maximumLeaseIDBytes)
            && !lease.connectionId.isEmpty && boundedSafe(lease.connectionId, maximumLeaseIDBytes)
            && !lease.surfaceId.isEmpty && boundedSafe(lease.surfaceId, maximumLeaseIDBytes)
            && lease.surfaceRevision > 0 && lease.surfaceRevision <= maximumSafeRevision
            && !lease.acquiredAt.isEmpty && boundedSafe(lease.acquiredAt, maximumLeaseIDBytes)
            && GatewayTimestamp.parse(lease.acquiredAt) != nil
    }

    private static func admit(_ owner: ExtensionOwner) -> Bool {
        boundedSafe(owner.id, 512) && boundedSafe(owner.title, 256) && boundedSafe(owner.source, 512)
    }

    private static func admit(_ state: ExtensionSemanticState) -> Bool {
        guard state.statuses.count <= 32, state.statusOwners.count <= 32, state.widgets.count <= 24,
              state.statusOwners.allSatisfy({ key, owner in state.statuses[key] != nil && admit(owner) }),
              state.statuses.allSatisfy({ !$0.key.isEmpty && boundedSafe($0.key, 256) && boundedSafe($0.value, 4 * 1_024, newlines: true) }),
              state.working.message.map({ boundedSafe($0, 8 * 1_024, newlines: true) }) ?? true,
              state.working.indicator.map({ indicator in
                  indicator.frames.count <= 32 && indicator.frames.allSatisfy({ boundedSafe($0, 256) })
                    && indicator.intervalMs.map({ $0 > 0 }) ?? true
              }) ?? true,
              state.hiddenThinkingLabel.map({ boundedSafe($0, 4 * 1_024, newlines: true) }) ?? true,
              state.title.map({ boundedSafe($0, 4 * 1_024, newlines: true) }) ?? true,
              state.editorRevision >= 0, boundedSafe(state.editorText, 192 * 1_024, newlines: true),
              Set(state.widgets.map(\.key)).count == state.widgets.count,
              state.widgets.allSatisfy({ widget in
                  !widget.key.isEmpty && boundedSafe(widget.key, 256) && (widget.revision ?? 0) > 0
                    && widget.owner.map(admit) ?? true
                    && widget.lines.count <= 12 && widget.lines.allSatisfy({ boundedSafe($0, 512) })
              }) else { return false }
        return true
    }

    private static func admit(_ interaction: ExtensionInteraction, hostEpoch: String, maximumRevision: Int) -> Bool {
        guard interaction.hostEpoch == hostEpoch, interaction.presentationRevision > 0,
              interaction.invocationId.map({ !$0.isEmpty && $0.utf8.count <= 256 }) ?? true,
              interaction.operationId.map({ !$0.isEmpty && $0.utf8.count <= 256 }) ?? true,
              interaction.presentationRevision <= maximumRevision,
              boundedSafe(interaction.id, 512), boundedSafe(interaction.title, 4 * 1_024, newlines: true),
              interaction.message.map({ boundedSafe($0, 32 * 1_024, newlines: true) }) ?? true,
              interaction.placeholder.map({ boundedSafe($0, 4 * 1_024) }) ?? true,
              interaction.prefill.map({ boundedSafe($0, 192 * 1_024, newlines: true) }) ?? true,
              interaction.expiresAt.map({ GatewayTimestamp.parse($0) != nil }) ?? true,
              (interaction.method != .select || (interaction.options?.isEmpty == false && interaction.placeholder == nil && interaction.prefill == nil && interaction.form == nil)),
              (interaction.method != .confirm || (interaction.options == nil && interaction.placeholder == nil && interaction.prefill == nil && interaction.form == nil)),
              (interaction.method != .input || (interaction.options == nil && interaction.form == nil)),
              (interaction.method != .editor || (interaction.options == nil && interaction.form == nil)),
              (interaction.method != .form || (interaction.options == nil && interaction.placeholder == nil && interaction.prefill == nil && interaction.message == nil && interaction.form.map({ admitForm($0) && $0.title == interaction.title }) == true)),
              (interaction.method == .form || interaction.form == nil),
              (interaction.method == .change || interaction.review == nil),
              (interaction.method != .change || (interaction.options == nil && interaction.placeholder == nil && interaction.prefill == nil && interaction.message == nil && interaction.form == nil && interaction.review.map({ admitReview($0) && $0.title == interaction.title }) == true)),
              interaction.options.map({ options in
                  interaction.method == .select && options.count <= 64 && Set(options).count == options.count
                    && options.allSatisfy({ boundedSafe($0, 2 * 1_024) })
              }) ?? true else { return false }
        return (try? JSONEncoder.gateway.encode(interaction).count).map { $0 <= 192 * 1_024 } ?? false
    }

    private static func admitReview(_ review: ChangeReview) -> Bool {
        review.digest.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
            && review.requiresTap && !review.items.isEmpty && review.items.count <= 50
            && boundedSafe(review.title, 4 * 1_024, newlines: true)
            && (review.reason.map { boundedSafe($0, 32 * 1_024, newlines: true) } ?? true)
            && review.items.allSatisfy { item in
                boundedSafe(item.label, 4 * 1_024, newlines: true)
                    && boundedSafe(item.before, 32 * 1_024, newlines: true)
                    && boundedSafe(item.after, 32 * 1_024, newlines: true)
                    && (item.detail.map { boundedSafe($0, 32 * 1_024, newlines: true) } ?? true)
                    && (item.exact.map { boundedSafe($0, 32 * 1_024, newlines: true) } ?? true)
            } && ((try? JSONEncoder.gateway.encode(review).count).map { $0 <= 32 * 1_024 } ?? false)
    }

    private static func admitForm(_ descriptor: ExtensionFormDescriptor) -> Bool {
        guard descriptor.version == 1,
              !descriptor.title.isEmpty, boundedSafe(descriptor.title, 4 * 1_024, newlines: true),
              (1...8).contains(descriptor.questions.count),
              Set(descriptor.questions.map(\.id)).count == descriptor.questions.count,
              Set(descriptor.questions.map(\.question)).count == descriptor.questions.count else { return false }
        let multiQuestion = descriptor.questions.count > 1
        let headers = descriptor.questions.compactMap { $0.header?.trimmingCharacters(in: .whitespacesAndNewlines) }
        if multiQuestion && (headers.count != descriptor.questions.count || Set(headers).count != headers.count) { return false }
        return descriptor.questions.allSatisfy { question in
            guard !question.id.isEmpty, boundedSafe(question.id, 256),
                  !question.question.isEmpty, question.question.utf16.count <= 1_000,
                  boundedSafe(question.question, 4 * 1_024),
                  question.context.map({ boundedSafe($0, 32 * 1_024, newlines: true) }) ?? true,
                  question.header.map({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf16.count <= 12 && boundedSafe($0, 256) }) ?? !multiQuestion,
                  (2...4).contains(question.options.count),
                  Set(question.options.map(\.id)).count == question.options.count,
                  Set(question.options.map(\.label)).count == question.options.count else { return false }
            return question.options.allSatisfy { option in
                !option.id.isEmpty && boundedSafe(option.id, 256)
                    && !option.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && boundedSafe(option.label, 2 * 1_024)
                    && (option.description.map({ boundedSafe($0, 2 * 1_024, newlines: true) }) ?? true)
            }
        }
    }

    package static func admit(_ surface: ExtensionSurface) -> Bool {
        let runs = surface.frame.lines.reduce(0) { $0 + $1.runs.count }
        guard !surface.id.isEmpty, boundedSafe(surface.id, 512), surface.revision > 0,
              surface.revision <= maximumSafeRevision,
              surface.provenance.map({ ($0.source.map { boundedSafe($0, 512) } ?? true) && ($0.path.map { boundedSafe($0, 512) } ?? true) }) ?? true,
              (1...maximumColumns).contains(surface.frame.width),
              (0...maximumLines).contains(surface.frame.height),
              surface.frame.lines.count == surface.frame.height,
              surface.frame.lines.allSatisfy({ visibleCellWidth($0.plainText) <= surface.frame.width }),
              surface.frame.plainText == surface.frame.lines.map(\.plainText).joined(separator: "\n"),
              runs <= maximumRuns,
              surface.kind != .unknown || !surface.frame.plainText.isEmpty,
              surface.frame.lines.allSatisfy(admit),
              let frameData = try? JSONEncoder.gateway.encode(surface.frame),
              frameData.count <= maximumFrameBytes else { return false }
        if let cursor = surface.frame.cursor {
            guard cursor.row >= 0, cursor.row < surface.frame.height,
                  cursor.column >= 0, cursor.column <= surface.frame.width else { return false }
        }
        return true
    }

    private static func admit(_ line: ExtensionFrameLine) -> Bool {
        guard !containsUnsafeControl(line.plainText),
              line.plainText == line.runs.map(\.text).joined() else { return false }
        return line.runs.allSatisfy { run in
            let style = run.style
            let flags = [style.bold, style.dim, style.italic, style.underline, style.inverse, style.strike]
            return !containsUnsafeControl(run.text)
                && flags.compactMap { $0 }.allSatisfy { $0 }
                && [style.foreground, style.background].compactMap { $0 }.allSatisfy(validColor)
                && (style.link.map(validLink) ?? true)
        }
    }

    private static func visibleCellWidth(_ value: String) -> Int {
        value.reduce(into: 0) { width, character in
            let unicodeScalars = Array(character.unicodeScalars)
            let scalars = unicodeScalars.map(\.value)
            let emojiWide = unicodeScalars.contains(where: { $0.properties.isEmojiPresentation })
                || (scalars.contains(0xfe0f) && unicodeScalars.contains(where: { $0.properties.isEmoji }))
            let wide = emojiWide || scalars.contains { scalar in
                scalar == 0x20e3
                    || (0x1100...0x115f).contains(scalar)
                    || (0x2329...0x232a).contains(scalar)
                    || (0x2e80...0xa4cf).contains(scalar)
                    || (0xac00...0xd7a3).contains(scalar)
                    || (0xf900...0xfaff).contains(scalar)
                    || (0xfe10...0xfe19).contains(scalar)
                    || (0xfe30...0xfe6f).contains(scalar)
                    || (0xff00...0xff60).contains(scalar)
                    || (0xffe0...0xffe6).contains(scalar)
                    || (0x1f000...0x1faff).contains(scalar)
                    || (0x20000...0x3fffd).contains(scalar)
            }
            width += wide ? 2 : 1
        }
    }

    private static func boundedSafe(_ value: String, _ maximumBytes: Int, newlines: Bool = false) -> Bool {
        value.utf8.count <= maximumBytes && !value.unicodeScalars.contains { scalar in
            let code = scalar.value
            if code == 0x0a || code == 0x0d { return !newlines }
            return code < 0x20 || (0x7f...0x9f).contains(code)
        }
    }

    private static func containsUnsafeControl(_ value: String) -> Bool {
        value.unicodeScalars.contains { scalar in
            scalar.value < 0x20 || (0x7f...0x9f).contains(scalar.value)
        }
    }

    private static func validColor(_ value: String) -> Bool {
        value.count == 7 && value.first == "#" && value.dropFirst().allSatisfy { $0.isHexDigit }
    }

    private static func validLink(_ value: String) -> Bool {
        guard value.utf8.count <= 2_048, !containsUnsafeControl(value),
              let scheme = URLComponents(string: value)?.scheme?.lowercased() else { return false }
        return ["http", "https", "mailto"].contains(scheme)
    }
}
