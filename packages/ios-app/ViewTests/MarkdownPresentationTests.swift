import XCTest
@testable import TronMobile

final class MarkdownPresentationTests: ShuffledTestCase {
    func testTableInterruptsParagraph() {
        let blocks = MarkdownPresentation.Document(
            source: "**Waiting on you**\n| a | b |\n|---|---|\n| 1 | 2 |"
        ).blocks
        XCTAssertEqual(blocks.count, 2)
        guard blocks.count == 2,
              case .paragraph(let heading) = blocks[0].kind,
              case .table(let rows) = blocks[1].kind else {
            return XCTFail("expected paragraph then table, got \(blocks.map(\.kind))")
        }
        XCTAssertEqual(heading.source, "**Waiting on you**")
        XCTAssertEqual(rows.map { $0.map(\.source) }, [["a", "b"], ["1", "2"]])
    }

    func testPipeLineWithoutSeparatorStaysParagraph() {
        let blocks = MarkdownPresentation.Document(source: "intro\n| not a table |\nmore").blocks
        XCTAssertEqual(blocks.count, 1)
        guard case .paragraph(let inline) = blocks.first?.kind else {
            return XCTFail("expected one paragraph, got \(blocks.map(\.kind))")
        }
        XCTAssertEqual(inline.source, "intro\n| not a table |\nmore")
    }

    func testIndentedTableLinesDoNotInterruptParagraph() {
        let source = "intro\n    | a | b |\n    |---|---|"
        let blocks = MarkdownPresentation.Document(source: source).blocks
        XCTAssertEqual(blocks.count, 1)
        guard case .paragraph(let inline) = blocks.first?.kind else {
            return XCTFail("expected one paragraph, got \(blocks.map(\.kind))")
        }
        XCTAssertEqual(inline.source, source)
    }
}
