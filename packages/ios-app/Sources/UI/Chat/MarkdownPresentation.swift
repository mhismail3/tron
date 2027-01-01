import Foundation

enum MarkdownPresentation: Sendable {
    struct Document: Hashable, Sendable {
        let source: String
        let blocks: [Block]
        private let closedInline: ClosedInline?

        init(source: String, rendersImages: Bool = false) {
            self.source = source
            blocks = ColdParser.parse(source, rendersImages: rendersImages)
            closedInline = nil
        }

        init(source: String, extending previous: Document) {
            self.source = source
            (blocks, closedInline) = ColdParser.parse(source, extending: previous, closedInline: previous.closedInline)
        }

        static func == (lhs: Document, rhs: Document) -> Bool {
            lhs.source == rhs.source && lhs.blocks == rhs.blocks
        }

        func hash(into hasher: inout Hasher) {
            hasher.combine(source)
            hasher.combine(blocks)
        }

        var accountedByteCount: Int {
            source.utf8.count + (closedInline?.markdown.utf8.count ?? 0) * 2
                + blocks.reduce(0) { $0 + $1.accountedByteCount }
        }
    }

    fileprivate struct ClosedInline: Sendable {
        let paragraphOffset: Int
        let markdown: String
        let value: AttributedString

        func shifted(by offset: Int) -> ClosedInline {
            ClosedInline(paragraphOffset: paragraphOffset + offset, markdown: markdown, value: value)
        }
    }

    struct SourceRange: Hashable, Sendable {
        let lowerBound: Int
        let upperBound: Int

        func shifted(by offset: Int) -> SourceRange {
            SourceRange(lowerBound: lowerBound + offset, upperBound: upperBound + offset)
        }
    }

    struct SourceIdentity: Hashable, Sendable {
        let sourceRange: SourceRange
        let content: String

        func shifted(by offset: Int) -> SourceIdentity {
            SourceIdentity(sourceRange: sourceRange.shifted(by: offset), content: content)
        }
    }

    struct Inline: Hashable, Sendable {
        let source: String
        let attributedString: AttributedString?

        var accessibilitySource: String { source }

        init(source: String, reflowSoftLineBreaks: Bool = true) {
            let markdownSource = reflowSoftLineBreaks
                ? MarkdownPresentation.reflowSoftLineBreaks(source)
                : source
            self.init(
                source: source,
                attributedString: try? AttributedString(
                    markdown: markdownSource,
                    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                )
            )
        }

        init(source: String, attributedString: AttributedString?) {
            self.source = source
            self.attributedString = attributedString
        }

        var accountedByteCount: Int {
            source.utf8.count * 2
        }
    }

    struct Block: Identifiable, Hashable, Sendable {
        enum Kind: Hashable, Sendable {
            case paragraph(Inline)
            case image(alt: String, destination: String)
            case heading(level: Int, inline: Inline)
            case code(language: String?, code: String)
            case quote(Inline)
            case list([ListItem])
            case table([[Inline]])
            case rule

            var accountedByteCount: Int {
                switch self {
                case .paragraph(let inline), .quote(let inline):
                    inline.accountedByteCount
                case .heading(_, let inline):
                    inline.accountedByteCount
                case .code(let language, let code):
                    (language?.utf8.count ?? 0) + code.utf8.count
                case .list(let items):
                    items.reduce(0) { $0 + $1.accountedByteCount }
                case .table(let rows):
                    rows.reduce(0) { total, row in
                        total + row.reduce(0) { $0 + $1.accountedByteCount }
                    }
                case .image(let alt, let destination):
                    alt.utf8.count + destination.utf8.count
                case .rule:
                    0
                }
            }
        }

        let id: SourceIdentity
        let sourceRange: SourceRange
        let kind: Kind
        let isOpenCodeFence: Bool

        var accountedByteCount: Int {
            id.content.utf8.count + kind.accountedByteCount
        }

        func shifted(by offset: Int) -> Block {
            let kind: Kind = if case .list(let items) = self.kind {
                .list(items.map { $0.shifted(by: offset) })
            } else {
                self.kind
            }
            return Block(
                id: id.shifted(by: offset),
                sourceRange: sourceRange.shifted(by: offset),
                kind: kind,
                isOpenCodeFence: isOpenCodeFence
            )
        }
    }

    struct ListItem: Identifiable, Hashable, Sendable {
        let id: SourceIdentity
        let sourceRange: SourceRange
        let depth: Int
        let marker: String
        let inline: Inline

        var accountedByteCount: Int {
            id.content.utf8.count + marker.utf8.count + inline.accountedByteCount
        }

        func shifted(by offset: Int) -> ListItem {
            ListItem(
                id: id.shifted(by: offset), sourceRange: sourceRange.shifted(by: offset),
                depth: depth, marker: marker, inline: inline
            )
        }
    }

    static func reflowSoftLineBreaks(_ source: String) -> String {
        guard source.utf8.contains(0x0A) else { return source.hasSuffix("\r") ? String(source.dropLast()) : source }
        let lines = source.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        guard lines.count > 1 else { return lines[0] }
        var result = lines[0]
        for index in 1..<lines.count {
            let previous = lines[index - 1]
            let current = lines[index]
            let trailingSlashes = previous.reversed().prefix(while: { $0 == "\\" }).count
            let preservesBreak = previous.trimmingCharacters(in: .whitespaces).isEmpty
                || current.trimmingCharacters(in: .whitespaces).isEmpty
                || previous.hasSuffix("  ") || trailingSlashes % 2 == 1
            if preservesBreak {
                result.append("\n")
                result.append(contentsOf: current)
            } else {
                while result.last == " " || result.last == "\t" { result.removeLast() }
                result.append(" ")
                result.append(contentsOf: current.drop(while: { $0 == " " || $0 == "\t" }))
            }
        }
        return result
    }

    static func reflowProse(_ source: String) -> String {
        let bytes = Array(source.utf8)
        var result = ""
        var offset = 0
        for block in ColdParser.parse(source) {
            result += String(decoding: bytes[offset..<block.sourceRange.lowerBound], as: UTF8.self)
            if case .paragraph = block.kind {
                let lines = block.id.content.components(separatedBy: "\n")
                let trailers = lines.allSatisfy {
                    $0.range(of: #"^[A-Za-z0-9-]+:[ \t]+\S"#, options: .regularExpression) != nil
                }
                result += trailers ? block.id.content : reflowSoftLineBreaks(block.id.content)
            } else {
                result += block.id.content
            }
            offset = block.sourceRange.upperBound
        }
        result += String(decoding: bytes[offset...], as: UTF8.self)
        return result
    }

    private struct SourceLine {
        let text: String
        let range: SourceRange
    }

    private enum ColdParser {
        static func parse(
            _ source: String,
            extending previous: Document,
            closedInline: ClosedInline?
        ) -> ([Block], ClosedInline?) {
            var source = source
            var previousSource = previous.source
            if let last = previous.blocks.last, case .paragraph = last.kind,
               last.sourceRange.upperBound == previousSource.utf8.count,
               last.id.content.utf8.reversed().prefix(while: { $0 != 0x0A })
                   .contains(where: { (0x41...0x5A).contains($0 & 0xDF) }),
               let appended: String = source.withUTF8({ current in
                   previousSource.withUTF8 { old in
                       guard current.count > old.count, memcmp(current.baseAddress!, old.baseAddress!, old.count) == 0,
                             !current[old.count...].contains(where: { $0 == 0x0A || $0 == 0x7C }) else { return nil }
                       return String(decoding: current[old.count...], as: UTF8.self)
                   }
               }) {
                let content = last.id.content + appended
                let offset = last.sourceRange.lowerBound
                let (inline, closed) = streamingInline(
                    content, offset: offset, after: closedInline?.paragraphOffset == offset ? closedInline : nil
                )
                let range = SourceRange(lowerBound: last.sourceRange.lowerBound, upperBound: source.utf8.count)
                var blocks = previous.blocks
                blocks[blocks.count - 1] = Block(
                    id: SourceIdentity(sourceRange: range, content: content),
                    sourceRange: range,
                    kind: .paragraph(inline),
                    isOpenCodeFence: false
                )
                return (blocks, closed)
            }
            let reuse: (count: Int, tail: String, offset: Int)? = source.withUTF8 { current in
                previousSource.withUTF8 { old in
                    let newline = UInt8(ascii: "\n")
                    guard let stableEnd = old.lastIndex(of: newline), current.count > stableEnd,
                          memcmp(current.baseAddress!, old.baseAddress!, stableEnd + 1) == 0 else { return nil }
                    for (index, block) in previous.blocks.enumerated().reversed() {
                        let terminator = block.sourceRange.upperBound + 1
                        guard terminator <= stableEnd else { continue }
                        let terminatorEnd = current[terminator...stableEnd].firstIndex(of: newline)!
                        let terminatorIsBlank = String(decoding: current[terminator..<terminatorEnd], as: UTF8.self)
                            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        guard terminatorEnd < stableEnd || terminatorIsBlank else { continue }
                        return (index + 1, String(decoding: current[terminator...], as: UTF8.self), terminator)
                    }
                    return nil
                }
            }
            guard let reuse else {
                let parsed = parse(source, streams: true, resuming: closedInline, previousLast: previous.blocks.last)
                return (parsed.blocks, parsed.closed)
            }
            let tail = parse(
                reuse.tail, streams: true, resuming: closedInline?.shifted(by: -reuse.offset),
                previousLast: previous.blocks.last
            )
            return (
                Array(previous.blocks.prefix(reuse.count)) + tail.blocks.map { $0.shifted(by: reuse.offset) },
                tail.closed?.shifted(by: reuse.offset)
            )
        }

        static func parse(_ source: String, rendersImages: Bool = false) -> [Block] {
            parse(source, rendersImages: rendersImages, streams: false, resuming: nil).blocks
        }

        private static func parse(
            _ source: String,
            rendersImages: Bool = false,
            streams: Bool,
            resuming: ClosedInline?,
            previousLast: Block? = nil
        ) -> (blocks: [Block], closed: ClosedInline?) {
            let lines = sourceLines(source)
            var result: [Block] = []
            var closed: ClosedInline?
            let contentEnd = streams
                ? (lines.lastIndex { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? -1) + 1
                : 0
            var index = 0

            while index < lines.count {
                let line = lines[index].text
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty {
                    index += 1
                    continue
                }
                if rendersImages, !line.hasPrefix("    "), !line.hasPrefix("\t"),
                   let match = trimmed.wholeMatch(of: /^!\[([^\]\n]*)\]\(([^)\s]+)\)$/) {
                    append(.image(alt: String(match.1), destination: String(match.2)),
                           lines: lines, start: index, end: index + 1, source: source, to: &result)
                    index += 1
                    continue
                }
                if line.hasPrefix("    ") || line.hasPrefix("\t") {
                    let start = index
                    var code: [String] = []
                    while index < lines.count {
                        let value = lines[index].text
                        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            code.append("")
                            index += 1
                        } else if value.hasPrefix("    ") {
                            code.append(String(value.dropFirst(4)))
                            index += 1
                        } else if value.hasPrefix("\t") {
                            code.append(String(value.dropFirst()))
                            index += 1
                        } else {
                            break
                        }
                    }
                    while code.last == "" { code.removeLast() }
                    append(
                        .code(language: nil, code: code.joined(separator: "\n")),
                        lines: lines,
                        start: start,
                        end: index,
                        source: source,
                        to: &result
                    )
                    continue
                }
                if let fence = codeFence(trimmed) {
                    let start = index
                    let language = String(trimmed.dropFirst(fence.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    index += 1
                    var code: [String] = []
                    while index < lines.count,
                          !closesFence(lines[index].text, marker: fence.marker, count: fence.count) {
                        code.append(lines[index].text)
                        index += 1
                    }
                    let isOpenCodeFence = index == lines.count
                    if !isOpenCodeFence { index += 1 }
                    append(
                        .code(language: language.isEmpty ? nil : language, code: code.joined(separator: "\n")),
                        lines: lines,
                        start: start,
                        end: index,
                        source: source,
                        isOpenCodeFence: isOpenCodeFence,
                        to: &result
                    )
                    continue
                }
                if let heading = heading(trimmed) {
                    append(
                        .heading(level: heading.0, inline: Inline(source: heading.1)),
                        lines: lines,
                        start: index,
                        end: index + 1,
                        source: source,
                        to: &result
                    )
                    index += 1
                    continue
                }
                if isRule(trimmed) {
                    append(.rule, lines: lines, start: index, end: index + 1, source: source, to: &result)
                    index += 1
                    continue
                }
                if trimmed.hasPrefix(">") {
                    let start = index
                    var values: [String] = []
                    while index < lines.count,
                          case let quoted = lines[index].text.unicodeScalars.drop(while: CharacterSet.whitespacesAndNewlines.contains),
                          quoted.first == ">" {
                        var content = quoted.dropFirst()
                        if content.first == " " { content = content.dropFirst() }
                        values.append(String(content))
                        index += 1
                    }
                    append(
                        .quote(Inline(source: values.joined(separator: "\n"))),
                        lines: lines,
                        start: start,
                        end: index,
                        source: source,
                        to: &result
                    )
                    continue
                }
                if listItemComponents(lines[index].text) != nil {
                    let start = index
                    var items: [ListItem] = []
                    if let previousLast, case .list(let prior) = previousLast.kind,
                       prior.count > 1, let last = prior.last {
                        let origin = previousLast.sourceRange.lowerBound
                        let shift = lines[start].range.lowerBound - origin
                        let length = last.sourceRange.lowerBound - origin
                        if source.utf8.dropFirst(lines[start].range.lowerBound)
                            .starts(with: previousLast.id.content.utf8.prefix(length)),
                           let resume = lines[start...].firstIndex(where: {
                               $0.range.lowerBound == last.sourceRange.lowerBound + shift
                           }),
                           listItemComponents(lines[resume].text) != nil {
                            items = prior.dropLast().map { $0.shifted(by: shift) }
                            index = resume
                        }
                    }
                    while index < lines.count, let item = listItemComponents(lines[index].text) {
                        let itemStart = index
                        let contentIndent = lines[index].text.count - item.text.count
                        var content = [item.text]
                        index += 1
                        while index < lines.count {
                            let continuation = lines[index].text
                            let indentation = continuation.prefix(while: { $0 == " " || $0 == "\t" }).count
                            guard !continuation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                                  indentation < contentIndent + 4,
                                  !isIndependentBlock(continuation) else { break }
                            content.append(String(continuation.dropFirst(indentation)))
                            index += 1
                        }
                        let range = SourceRange(lowerBound: lines[itemStart].range.lowerBound, upperBound: lines[index - 1].range.upperBound)
                        items.append(ListItem(
                            id: identity(range: range, source: source), sourceRange: range,
                            depth: item.depth, marker: item.marker,
                            inline: Inline(source: content.joined(separator: "\n"))
                        ))
                    }
                    append(
                        .list(items),
                        lines: lines,
                        start: start,
                        end: index,
                        source: source,
                        to: &result
                    )
                    continue
                }
                if index + 1 < lines.count, line.contains("|"), isTableSeparator(lines[index + 1].text) {
                    let start = index
                    func row(_ text: String) -> [Inline] { cells(text).map { Inline(source: $0) } }
                    var rows: [[Inline]]
                    if let previousLast, case .table(let prior) = previousLast.kind,
                       prior.count > 1,
                       let newline = previousLast.id.content.utf8.lastIndex(of: 0x0A),
                       source.utf8.dropFirst(lines[start].range.lowerBound)
                           .starts(with: previousLast.id.content.utf8[...newline]) {
                        rows = Array(prior.dropLast())
                        index += prior.count
                    } else {
                        rows = [row(line)]
                        index += 2
                    }
                    while index < lines.count, lines[index].text.contains("|") {
                        rows.append(row(lines[index].text))
                        index += 1
                    }
                    append(
                        .table(rows),
                        lines: lines,
                        start: start,
                        end: index,
                        source: source,
                        to: &result
                    )
                    continue
                }

                let start = index
                var paragraph = [line]
                index += 1
                while index < lines.count {
                    let next = lines[index].text
                    let value = next.trimmingCharacters(in: .whitespacesAndNewlines)
                    if value.isEmpty || codeFence(value) != nil || heading(value) != nil
                        || value.hasPrefix(">") || listItemComponents(next) != nil
                        || isRule(value) || (rendersImages && value.wholeMatch(of: /^!\[([^\]\n]*)\]\(([^)\s]+)\)$/) != nil)
                        || (next.contains("|") && !next.hasPrefix("    ") && !next.hasPrefix("\t") && index + 1 < lines.count && isTableSeparator(lines[index + 1].text)
                            && cells(next).count == cells(lines[index + 1].text).count) {
                        break
                    }
                    paragraph.append(next)
                    index += 1
                }
                let content = paragraph.joined(separator: "\n")
                let offset = lines[start].range.lowerBound
                let resumed = resuming?.paragraphOffset == offset ? resuming : nil
                let inline: Inline
                if streams, resumed != nil || index >= contentEnd {
                    (inline, closed) = streamingInline(content, offset: offset, after: resumed)
                } else {
                    inline = Inline(source: content)
                }
                append(.paragraph(inline), lines: lines, start: start, end: index, source: source, to: &result)
            }
            return (result, closed?.paragraphOffset == result.last?.sourceRange.lowerBound ? closed : nil)
        }

        private static func streamingInline(
            _ source: String,
            offset: Int,
            after closed: ClosedInline?
        ) -> (Inline, ClosedInline?) {
            var markdown = reflowSoftLineBreaks(source)
            return markdown.withUTF8 { bytes in
                let reused = closed.flatMap {
                    isResumable(bytes, at: $0.markdown.utf8.count) && bytes.starts(with: $0.markdown.utf8) ? $0 : nil
                }
                let start = reused?.markdown.utf8.count ?? 0
                guard let parsed = try? AttributedString(
                    markdown: String(decoding: bytes[start...], as: UTF8.self),
                    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                ) else { return (Inline(source: source), nil) }
                let value = reused.map { $0.value + parsed } ?? parsed
                let inline = Inline(source: source, attributedString: value)
                guard bytes.first(where: { $0 != 0x20 && $0 != 0x09 }) != 0x5B else { return (inline, nil) }
                let rendered = parsed.utf8
                var lowest = rendered.startIndex
                var highest = rendered.endIndex
                for run in parsed.runs {
                    if run.attributes != AttributeContainer() { lowest = run.range.upperBound }
                    if highest == rendered.endIndex, run.inlinePresentationIntent?.contains(.code) != true,
                       let special = parsed[run.range].utf8.firstIndex(where: { "`*_~[]<".utf8.contains($0) }) {
                        highest = special
                    }
                }
                var split = bytes.count
                var boundary = rendered.endIndex
                var found = false
                while !found, split - 1 > start, boundary > lowest,
                      case let previous = rendered.index(before: boundary),
                      rendered[previous] == bytes[split - 1], bytes[split - 1] != 0x5C, bytes[split - 1] != 0x26 {
                    split -= 1
                    boundary = previous
                    found = boundary <= highest && isResumable(bytes, at: split)
                        && !" \t\r\n[".utf8.contains(bytes[split - 1])
                }
                guard found else { return (inline, reused) }
                return (inline, ClosedInline(
                    paragraphOffset: offset,
                    markdown: String(decoding: bytes[..<split], as: UTF8.self),
                    value: AttributedString(value[..<value.utf8.index(
                        value.endIndex, offsetBy: rendered.distance(from: rendered.endIndex, to: boundary)
                    )])
                ))
            }
        }

        private static func isResumable(_ bytes: UnsafeBufferPointer<UInt8>, at index: Int) -> Bool {
            index + 1 < bytes.count && bytes[index] == 0x20 && !" \t\r\n[".utf8.contains(bytes[index + 1])
        }

        private static func sourceLines(_ source: String) -> [SourceLine] {
            let values = source.components(separatedBy: "\n")
            var offset = 0
            return values.enumerated().map { index, text in
                let end = offset + text.utf8.count
                defer { offset = end + (index + 1 < values.count ? 1 : 0) }
                return SourceLine(text: text, range: .init(lowerBound: offset, upperBound: end))
            }
        }

        private static func append(
            _ kind: Block.Kind,
            lines: [SourceLine],
            start: Int,
            end: Int,
            source: String,
            isOpenCodeFence: Bool = false,
            to result: inout [Block]
        ) {
            let range = SourceRange(
                lowerBound: lines[start].range.lowerBound,
                upperBound: lines[end - 1].range.upperBound
            )
            result.append(Block(
                id: identity(range: range, source: source),
                sourceRange: range,
                kind: kind,
                isOpenCodeFence: isOpenCodeFence
            ))
        }

        private static func identity(range: SourceRange, source: String) -> SourceIdentity {
            let utf8 = source.utf8
            let lower = utf8.index(utf8.startIndex, offsetBy: range.lowerBound)
            let upper = utf8.index(utf8.startIndex, offsetBy: range.upperBound)
            return SourceIdentity(sourceRange: range, content: String(decoding: utf8[lower..<upper], as: UTF8.self))
        }

        private static func isIndependentBlock(_ line: String) -> Bool {
            let value = line.trimmingCharacters(in: .whitespaces)
            return heading(value) != nil || value.hasPrefix(">") || listItemComponents(line) != nil || isRule(value)
                || codeFence(value) != nil
        }

        private static func heading(_ line: String) -> (Int, String)? {
            let count = line.prefix(while: { $0 == "#" }).count
            guard (1...6).contains(count), line.dropFirst(count).first == " " else { return nil }
            return (count, String(line.dropFirst(count + 1)))
        }

        private static func isRule(_ line: String) -> Bool {
            let value = line.replacingOccurrences(of: " ", with: "")
            return value.count >= 3 && Set(value).count == 1 && "-*_".contains(value.first!)
        }

        private static func codeFence(_ line: String) -> (marker: Character, count: Int)? {
            guard let marker = line.first, marker == "`" || marker == "~" else { return nil }
            let count = line.prefix(while: { $0 == marker }).count
            return count >= 3 ? (marker, count) : nil
        }

        private static func closesFence(_ line: String, marker: Character, count: Int) -> Bool {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let fence = codeFence(trimmed), fence.marker == marker, fence.count >= count else { return false }
            return trimmed.dropFirst(fence.count).isEmpty
        }

        private static func listItemComponents(_ line: String) -> (depth: Int, marker: String, text: String)? {
            let leading = line.prefix(while: { $0 == " " || $0 == "\t" })
            let depth = leading.reduce(0) { $0 + ($1 == "\t" ? 2 : 1) } / 2
            let value = line.dropFirst(leading.count)
            if value.hasPrefix("- ") || value.hasPrefix("* ") || value.hasPrefix("+ ") {
                return (depth, "•", String(value.dropFirst(2)))
            }
            if let dot = value.firstIndex(of: "."),
               Int(value[..<dot]) != nil,
               value.index(after: dot) < value.endIndex,
               value[value.index(after: dot)] == " " {
                return (depth, String(value[...dot]), String(value[value.index(dot, offsetBy: 2)...]))
            }
            return nil
        }

        private static func isTableSeparator(_ line: String) -> Bool {
            let values = cells(line)
            return !values.isEmpty && values.allSatisfy {
                $0.trimmingCharacters(in: CharacterSet(charactersIn: "-: ")).isEmpty && $0.contains("-")
            }
        }

        private static func cells(_ line: String) -> [String] {
            var value = line.trimmingCharacters(in: .whitespaces)
            if value.hasPrefix("|") { value.removeFirst() }
            if value.hasSuffix("|") { value.removeLast() }
            return value.split(separator: "|", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
        }
    }
}
