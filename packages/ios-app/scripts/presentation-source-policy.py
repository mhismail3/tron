#!/usr/bin/env python3
"""Guard the native sheet implementation boundary, not arbitrary SwiftUI semantics.

System picker bindings still require behavioral lifecycle tests. App-owned
confirmations must use the shared Tron sheet, including interpreted alerts.
This lexical guard does not prove action admission or dismissal semantics.
Entry lists use the shared TronListCard, never a grouped List style of their own.
The lift surface (`tronScrollSurface`) has two callers: TronFeedCard for list
entries and the length-aware long-content surface; everything else is glass.

It also keeps sheet content's state with its presentation (#1073): SwiftUI
rebuilds a presented sheet's content, with fresh `@State`, when the app returns
from the background, so a view constructed directly as managed-sheet content
(a `tronManagedSheet` closure, or a progressive settings link's destination)
declares `@PresentationState` instead. A `@State` that is genuinely view-local
says why on its line: `// view-local: <reason>`. The behavioral proof is
TronForegroundCaptureUITests at the UIKit/socket boundary; the paired-Gateway
journey is RealGatewayPairAndChatUITests.testForegroundAndReconnectKeepSheetsAndTheirContent.
"""
import pathlib
import re
import sys

OWNER = pathlib.PurePosixPath("State/ManagedSheetPresentation.swift")
NON_CODE = re.compile(r'//[^\n]*|/\*[\s\S]*?\*/|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"')
PRESENTATION = re.compile(r"\.\s*(sheet|fullScreenCover)\s*\(")
SEARCH_OWNER = pathlib.PurePosixPath("UI/Theme/TronSheetSearch.swift")
SEARCH = re.compile(r"\.\s*(searchable|searchScopes|searchSuggestions)\s*\(|\bUISearch(?:Bar|Controller|TextField)\b")
GROUPED_LIST = re.compile(r"\.\s*(?:listStyle\s*\(\s*(?:\.(?:insetGrouped|grouped)\b|(?:Inset)?GroupedListStyle\s*\()|listRowSpacing\s*\(|listSectionSpacing\s*\()")
SCROLL_SURFACE = re.compile(r"(?<!func )\btronScrollSurface\s*\(")
SCROLL_SURFACE_OWNERS = {pathlib.PurePosixPath("UI/Components/TronList.swift"), pathlib.PurePosixPath("UI/Theme/TronPresentation.swift")}
SYSTEM_CONFIRMATION = re.compile(r"\.\s*(?:alert|confirmationDialog|actionSheet)\s*\(|\b(?:Alert|ActionSheet|UIActionSheet|UIAlertController|UIAlertAction)\b")
SCROLL_INDICATORS = re.compile(r"\.\s*scrollIndicators\s*\(")
SCROLL_INDICATORS_OWNERS = {
    pathlib.PurePosixPath("App/TronMobileApp.swift"),
    OWNER,
    pathlib.PurePosixPath("UI/Chat/ChatTranscriptScrollView.swift"),
}
SHOWS_INDICATORS_PARAM = re.compile(r"\bshowsIndicators\s*:")
TRUNCATION_MODE = re.compile(r"\.\s*truncationMode\s*\(")
SESSION_ROW_KEEPS_TAIL_TRUNCATION = pathlib.PurePosixPath("UI/Chat/DashboardListRow.swift")
TRUNCATION_MODE_OWNERS = {
    pathlib.PurePosixPath("App/TronMobileApp.swift"),
    OWNER,
    pathlib.PurePosixPath("UI/Components/InAppNoticePresentation.swift"),
    SESSION_ROW_KEEPS_TAIL_TRUNCATION,
}
UIKIT_END_TRUNCATION = re.compile(r"\bbyTruncating(?:Tail|Head)\b")


def mask(text):
    return NON_CODE.sub(lambda match: "\n" * match.group().count("\n"), text)


def _balanced(code, start, opening, closing):
    """The text inside the bracket at `start`, or None if it never closes."""
    depth = 0
    for index in range(start, len(code)):
        if code[index] == opening:
            depth += 1
        elif code[index] == closing:
            depth -= 1
            if depth == 0:
                return start, index
    return None


def _trailing_closure(code, open_paren):
    span = _balanced(code, open_paren, "(", ")")
    if not span:
        return None
    index = span[1] + 1
    while index < len(code) and code[index] in " \t\n":
        index += 1
    if index >= len(code) or code[index] != "{":
        return None
    inner = _balanced(code, index, "{", "}")
    return code[inner[0] + 1:inner[1]] if inner else None


VIEW = re.compile(r"\bstruct\s+([A-Z]\w*)\s*(?:<[^>{]*>)?\s*:\s*[^{]*\bView\b[^{]*\{")
SHEET_CALL = re.compile(r"\.tronManagedSheet\s*\(|\b(?:TronProgressiveSheetLink|settingsLink)\s*\(")
DESTINATION = re.compile(r"\bdestination\s*:\s*\{")
CONSTRUCTED = re.compile(r"\b([A-Z]\w*)\s*[({]")
STATE = re.compile(r"@State\b")
VIEW_LOCAL = re.compile(r"//\s*view-local:\s*\S")


def sheet_state_violations(sources):
    """`sources` maps a relative path to its text."""
    code = {path: mask(text) for path, text in sources.items()}
    views = {}
    for path, text in code.items():
        for match in VIEW.finditer(text):
            views.setdefault(match.group(1), []).append((path, match.end() - 1))
    roots = set()
    for text in code.values():
        bodies = [_trailing_closure(text, match.end() - 1) for match in SHEET_CALL.finditer(text)]
        for match in DESTINATION.finditer(text):
            span = _balanced(text, match.end() - 1, "{", "}")
            bodies.append(text[span[0] + 1:span[1]] if span else None)
        for body in filter(None, bodies):
            roots.update(name for name in CONSTRUCTED.findall(body) if name in views)
    failures = []
    for name in sorted(roots):
        for path, brace in views[name]:
            span = _balanced(code[path], brace, "{", "}")
            if not span:
                continue
            lines = sources[path].split("\n")
            for match in STATE.finditer(code[path], span[0], span[1]):
                line = code[path].count("\n", 0, match.start()) + 1
                if not VIEW_LOCAL.search(lines[line - 1]):
                    failures.append(
                        f"{path}:{line}: @State in sheet content {name} is reset when SwiftUI rebuilds the "
                        "sheet; use @PresentationState or mark it `// view-local: <reason>`"
                    )
    return failures


def violations(relative_path, text):
    code = NON_CODE.sub(lambda match: "\n" * match.group().count("\n"), text)
    return [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        f"raw {match.group(1)} must use the managed presentation owner"
        for match in PRESENTATION.finditer(code)
        if pathlib.PurePosixPath(relative_path) != OWNER
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "system confirmation must use the shared Tron confirmation sheet"
        for match in SYSTEM_CONFIRMATION.finditer(code)
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "search must use the shared sheet search (tronSheetSearch)"
        for match in SEARCH.finditer(code)
        if pathlib.PurePosixPath(relative_path) != SEARCH_OWNER
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "entry lists must use the shared TronListCard"
        for match in GROUPED_LIST.finditer(code)
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "tronScrollSurface is for TronFeedCard and tronLongContentSurface only; use glass"
        for index, match in enumerate(SCROLL_SURFACE.finditer(code))
        if pathlib.PurePosixPath(relative_path) not in SCROLL_SURFACE_OWNERS or index > 0
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "scrollIndicators is set only at the app root, the managed sheet surface and the chat transcript owner"
        for match in SCROLL_INDICATORS.finditer(code)
        if pathlib.PurePosixPath(relative_path) not in SCROLL_INDICATORS_OWNERS
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "ScrollView's showsIndicators parameter is legacy; scrollIndicators owners set visibility"
        for match in SHOWS_INDICATORS_PARAM.finditer(code)
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "truncationMode is set only at the app root, the managed sheet surface, the notice overlay host and DashboardListRow (session rows pass tail)"
        for match in TRUNCATION_MODE.finditer(code)
        if pathlib.PurePosixPath(relative_path) not in TRUNCATION_MODE_OWNERS
    ] + [
        f"{relative_path}:{code.count(chr(10), 0, match.start()) + 1}: "
        "UIKit labels truncate in the middle (byTruncatingMiddle)"
        for match in UIKIT_END_TRUNCATION.finditer(code)
    ]


if __name__ == "__main__":
    root = pathlib.Path(sys.argv[1])
    sources = {path.relative_to(root).as_posix(): path.read_text() for path in sorted(root.rglob("*.swift"))}
    failures = [failure for path, text in sources.items() for failure in violations(path, text)]
    failures += sheet_state_violations(sources)
    if failures:
        print("\n".join(failures), file=sys.stderr)
        sys.exit(1)
