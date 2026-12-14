import SwiftUI
import TronMobileCore

struct AgentInstructionsProjection: Equatable {
    enum Source: Hashable {
        case pi, module(String), package(String), local(scope: String, path: String), file(String), extensionAdded

        init?(_ value: JSONValue?) {
            guard let object = value?.objectValue else { return nil }
            let name = object["name"]?.stringValue, path = object["path"]?.stringValue
            switch object["kind"]?.stringValue {
            case "pi": self = .pi
            case "module": guard let name else { return nil }; self = .module(name)
            case "package": guard let name else { return nil }; self = .package(name)
            case "local": guard let path, let scope = object["scope"]?.stringValue else { return nil }; self = .local(scope: scope, path: path)
            case "file": guard let path else { return nil }; self = .file(path)
            case "extension": self = .extensionAdded
            default: return nil
            }
        }
    }

    struct Entry: Identifiable, Equatable {
        let id: String
        let name: String?
        let path: String?
        let text: String
        let tools: [String]
        let source: Source
    }

    struct Section: Identifiable, Equatable {
        let id: String
        let perTurn: Bool
        let text: String
        let source: Source?
        let entries: [Entry]
    }

    let text: String
    let sections: [Section]

    init?(context: JSONValue?) {
        guard let object = context?.objectValue?["instructions"]?.objectValue,
              let text = object["text"]?.stringValue,
              let rawSections = object["sections"]?.arrayValue else { return nil }
        self.text = text
        sections = rawSections.compactMap { value in
            guard let section = value.objectValue,
                  let id = section["id"]?.stringValue,
                  let body = section["text"]?.stringValue else { return nil }
            let entries = (section["entries"]?.arrayValue ?? []).enumerated().compactMap { index, value -> Entry? in
                guard let entry = value.objectValue, let text = entry["text"]?.stringValue,
                      let source = Source(entry["source"]) else { return nil }
                return Entry(
                    id: "\(id).\(index)",
                    name: entry["name"]?.stringValue,
                    path: entry["path"]?.stringValue,
                    text: text,
                    tools: entry["tools"]?.arrayValue?.compactMap(\.stringValue) ?? [],
                    source: source
                )
            }
            return Section(
                id: id,
                perTurn: section["timing"]?.stringValue == "turn",
                text: body,
                source: Source(section["source"]),
                entries: entries
            )
        }
    }
}

enum AgentInstructionsPresentation {
    struct SectionCopy: Equatable {
        let title: String
        let purpose: String
    }

    static func copy(for section: AgentInstructionsProjection.Section) -> SectionCopy {
        switch section.id {
        case "preamble":
            SectionCopy(title: "Opening", purpose: "Sets the agent's basic role. Tron writes it.")
        case "tools":
            SectionCopy(title: "Tools", purpose: "A one-line summary of each tool the model can call right now. Pi builds this list from the active tools; each tool's full input schema is sent separately.")
        case "rules":
            SectionCopy(title: "Rules", purpose: "Working rules. Pi adds its own defaults, then the guidelines each active tool contributes, with duplicates removed.")
        case "docs":
            SectionCopy(title: "Pi Documentation", purpose: "Where the agent finds Pi's SDK documentation, used only when you ask about Pi itself.")
        case "global_context":
            SectionCopy(title: "Global Context", purpose: "The AGENTS.md in Tron's agent folder, included in full. It applies to every project and session.")
        case "project_context":
            SectionCopy(title: "Project Instructions", purpose: "AGENTS.md or CLAUDE.md files, included in full: one per folder from the root down to the working directory.")
        case "skills":
            SectionCopy(title: "Skills", purpose: "An index of available skills. Only each name, description and location is included; the agent reads a skill's file when a task matches it.")
        case "project_skills":
            SectionCopy(title: "Project Skills", purpose: "An index of this project's skills, read the same way as Skills.")
        case "model":
            SectionCopy(title: "Model", purpose: "Names the model answering this session. Pi writes it.")
        case "cwd":
            SectionCopy(title: "Working Directory", purpose: "The folder this session works in. Relative paths resolve against it.")
        case "mcp_servers":
            SectionCopy(title: "MCP Servers", purpose: "MCP servers whose tools are reached through codemode or search, with a short description of each server.")
        case "codemode":
            SectionCopy(title: "Codemode", purpose: "The tool namespaces codemode scripts can call. Pi writes it.")
        case "agent_browser":
            SectionCopy(title: "Agent Browser", purpose: "How to use Tron's managed browser. Tron's browser module adds it at the start of every turn.")
        case "task":
            SectionCopy(title: "Task", purpose: "The contract of a delegated task: how the worker checks in, asks and reports. Tron adds it to task workers each turn.")
        case "tron":
            SectionCopy(title: "Tron Operating Context", purpose: "Added by Tron at the start of every turn: who the agent is, where it works, and Tron's safety rules. It reflects the current tools and workspace and is never saved in the session.")
        case "home_rules":
            SectionCopy(title: "Home Rules", purpose: "Tron Home's own rules from context/home/rules.md, read at the context commit Home is pinned to. Tron adds them to every Home request.")
        case "home_profile":
            SectionCopy(title: "Learned Profile", purpose: "The index of profile areas Home can read. Tron adds it to every Home request; the notes themselves are read on demand.")
        case "appended":
            SectionCopy(title: "Added This Turn", purpose: "Text an extension appended to the prompt for the current turn.")
        case "prompt":
            SectionCopy(title: "Replaced Prompt", purpose: "An extension replaced the prompt for this turn, so it can't be split into sections. This is the exact text the model receives.")
        default:
            SectionCopy(title: section.id.replacingOccurrences(of: "_", with: " ").capitalized,
                        purpose: "A section an extension added to the prompt.")
        }
    }

    static func summary(for section: AgentInstructionsProjection.Section) -> String {
        switch section.id {
        case "tools": return count(section.entries.count, "tool")
        case "rules":
            let fromTools = section.entries.filter { !$0.tools.isEmpty }.count
            return "\(count(section.entries.count, "rule")) · \(fromTools) from tools"
        case "global_context", "project_context": return section.entries.compactMap { $0.name }.joined(separator: ", ")
        case "skills": return count(section.entries.count, "skill")
        case "cwd": return displayPath(section.text)
        default: return ""
        }
    }

    static func owner(_ section: AgentInstructionsProjection.Section) -> String? {
        if let source = shared(section) { return sourceTag(source) }
        let tags = Set(section.entries.map { sourceTag($0.source) })
        return tags.count == 1 ? tags.first : nil
    }

    static func shared(_ section: AgentInstructionsProjection.Section) -> AgentInstructionsProjection.Source? {
        if let source = section.source { return source }
        let sources = Set(section.entries.map(\.source))
        return sources.count == 1 ? sources.first : nil
    }

    static func sourceTag(_ source: AgentInstructionsProjection.Source) -> String {
        switch source {
        case .pi: "Pi"
        case .module: "Tron"
        case .package: "Package"
        case .local(let scope, _): scope == "project" ? "Project" : "User"
        case .file: "File"
        case .extensionAdded: "Extension"
        }
    }

    static func sourceDetail(_ source: AgentInstructionsProjection.Source) -> String {
        switch source {
        case .pi: "Built into Pi"
        case .module(let name): "Tron module \(name)"
        case .package(let name): "Package \(name)"
        case .local(_, let path), .file(let path): displayPath(path)
        case .extensionAdded: "Added by an extension"
        }
    }

    static func displayPath(_ path: String) -> String {
        path.replacingOccurrences(of: #"^/Users/[^/]+"#, with: "~", options: .regularExpression)
    }

    private static func count(_ value: Int, _ noun: String) -> String {
        "\(value) \(noun)\(value == 1 ? "" : "s")"
    }
}

struct AgentInstructionsSheet: View {
    static let title = "Instructions"
    let sessionID: String
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @PresentationState private var loading = true
    @PresentationState private var loadingRequest: UUID?

    var body: some View {
        AgentInstructionsListSheet(title: Self.title) {
            if let projection = AgentInstructionsProjection(context: model.context) {
                AgentInstructionsOverview(projection: projection)
            } else if loading {
                TronSheetLoadingState(label: "Loading instructions…", accent: .tronAccent)
            } else {
                TronInfoCard(icon: "doc.text", text: "Instructions are unavailable for this session.", accent: .tronAccent)
                    .padding(18)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: model.sessionContextRevision(for: sessionID),
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            guard presentationActivity.allowsPresentationPublication else { return }
            let request = UUID()
            loadingRequest = request
            loading = true
            await model.loadContext(sessionID: sessionID)
            guard !Task.isCancelled, loadingRequest == request,
                  presentationActivity.allowsPresentationPublication else { return }
            loading = false
        }
    }
}

private struct AgentInstructionsListSheet<Content: View>: View {
    let title: String
    private var accent: Color { .tronAccent }
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            content()
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        TronSheetTitle(title: title, accent: accent)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button { dismiss() } label: {
                            Image(systemName: "checkmark")
                                .font(TronTypography.buttonSM)
                                .tronToolbarAction(accent: accent)
                        }
                        .accessibilityLabel("Done")
                    }
                }
                .tint(accent)
        }
        .tronTopBlur(.sheet)
        .tronSettingsVisualTheme(accent: accent)
    }
}

private struct AgentInstructionsReading: Identifiable {
    let id: String
    let title: String
    let text: String
}

private struct AgentInstructionsReader: View {
    let reading: AgentInstructionsReading

    var body: some View {
        TronDocumentSheet(title: reading.title) {
            PreparedAgentInstructions(instructions: reading.text)
                .tronScrollEdgeChrome()
        }
        .tronSettingsVisualTheme(accent: .tronAccent)
    }
}

struct AgentInstructionsOverview: View {
    let projection: AgentInstructionsProjection
    @State private var selection: AgentInstructionsProjection.Section?
    @State private var reading: AgentInstructionsReading?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: TronListMetrics.feedGap) {
                TronSettingsCaption("The model reads these sections in this order for every turn. Open one to see where it comes from.").containerValue(\.tronSettingsSection, false)
                TronListSectionHeader(title: "Sections", count: projection.sections.count)
                    .padding(.top, TronListMetrics.sectionGap - TronListMetrics.feedGap)
                ForEach(projection.sections) { section in
                    TronListCard(AgentInstructionsPresentation.rowContent(section), identifier: "agent-instructions-section-\(section.id)") {
                        selection = section
                    }
                }
                TronListCard(TronListRowContent(title: "View Full Prompt", subtext: "\(projection.text.count.formatted()) characters"),
                             identifier: "agent-instructions-full-prompt") {
                    reading = AgentInstructionsReading(id: "full", title: "Full Prompt", text: projection.text)
                }
                .padding(.top, TronListMetrics.sectionGap - TronListMetrics.feedGap)
                TronSettingsCaption("Some model providers add their own text to each request. That text is not part of these instructions.").containerValue(\.tronSettingsSection, false)
            }
            .tronSheetContentInsets(top: 4)
        }
        .tronScrollEdgeChrome()
        .tronManagedSheet(item: $selection, identity: { "agent-instructions.section.\($0.id)" }) { selection in
            AgentInstructionsSectionSheet(section: selection)
        }
        .tronManagedSheet(item: $reading, identity: { "agent-instructions.reading.\($0.id)" }) { reading in
            AgentInstructionsReader(reading: reading)
        }
    }
}

extension AgentInstructionsPresentation {
    static func rowContent(_ section: AgentInstructionsProjection.Section) -> TronListRowContent {
        let summary = summary(for: section)
        return TronListRowContent(
            title: copy(for: section).title,
            subtext: summary.isEmpty ? nil : summary,
            monoSubtext: summary.hasPrefix("/") || summary.hasPrefix("~/"),
            tagsBesideText: true,
            tags: ([section.perTurn ? "Each turn" : nil, owner(section)] as [String?]).compactMap { $0 }.map { TronListTag(text: $0) })
    }
}

private struct AgentInstructionsSectionSheet: View {
    let section: AgentInstructionsProjection.Section
    @PresentationState private var reading: AgentInstructionsReading?

    private static let inlineLimit = 2_400

    private var copy: AgentInstructionsPresentation.SectionCopy { AgentInstructionsPresentation.copy(for: section) }
    private var accent: Color { .tronAccent }

    var body: some View {
        AgentInstructionsListSheet(title: copy.title) {
            ScrollView {
                TronSettingsSections(alignment: .leading, spacing: TronSpacing.section, lazy: true) {
                    Text(copy.purpose)
                        .font(TronTypography.body)
                        .foregroundStyle(Color.tronPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .tronGlassSurface()
                        .accessibilityIdentifier("agent-instructions-purpose")
                    if source != nil || section.perTurn {
                        sourceGroup
                    }
                    if section.entries.isEmpty {
                        bodyGroup
                    } else {
                        entryGroup
                    }
                }
                .tronSheetContentInsets()
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .defaultScrollAnchor(.top)
            .tronScrollEdgeChrome()
            .tronManagedSheet(item: $reading, identity: { "agent-instructions.section.reading.\($0.id)" }) { reading in
                AgentInstructionsReader(reading: reading)
            }
        }
    }

    private var source: AgentInstructionsProjection.Source? { AgentInstructionsPresentation.shared(section) }

    private var sourceGroup: some View {
        TronSettingsGroup("Source") {
            if let source {
                TronSettingsRow(icon: "shippingbox", title: AgentInstructionsPresentation.sourceDetail(source), accent: accent)
            }
            if section.perTurn {
                if source != nil { TronSettingsDivider(accent: accent) }
                TronSettingsRow(
                    icon: "arrow.clockwise",
                    title: "Added each turn",
                    subtitle: "Rebuilt for every turn and never saved in the session",
                    accent: accent
                )
            }
        }
    }

    private var bodyGroup: some View {
        let long = section.text.count > Self.inlineLimit
        return TronSettingsGroup("Content", surfaceStyle: .scrollOptimized) {
            Text(verbatim: long ? String(section.text.prefix(600)) + "…" : section.text)
                .font(TronTypography.codeJSON)
                .foregroundStyle(Color.tronPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
            if long {
                TronSettingsDivider(accent: accent)
                Button {
                    reading = AgentInstructionsReading(id: section.id, title: copy.title, text: section.text)
                } label: {
                    TronSettingsRow(
                        icon: "doc.text.magnifyingglass",
                        title: "Read \(copy.title)",
                        subtitle: "\(section.text.count.formatted()) characters",
                        accent: accent
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("agent-instructions-read-\(section.id)")
            }
        }
    }

    private var entryGroup: some View {
        TronSettingsGroup(
            entryGroupTitle,
            detail: section.id == "rules" ? AgentInstructionsPresentation.summary(for: section) : nil,
            surfaceStyle: .scrollOptimized
        ) {
            ForEach(Array(section.entries.enumerated()), id: \.element.id) { index, entry in
                if index > 0 { TronSettingsDivider(accent: accent) }
                if isFileSection {
                    fileRow(entry)
                } else {
                    AgentInstructionsEntryRow(entry: entry, shared: source)
                        .accessibilityIdentifier("agent-instructions-entry-\(entry.id)")
                        .tronListMarkers("agent-instructions-entry-\(entry.id)")
                }
            }
        }
    }

    private var isFileSection: Bool { section.id == "project_context" || section.id == "global_context" }

    private var entryGroupTitle: String {
        switch section.id {
        case "tools": "Tools"
        case "rules": "Rules"
        case "skills": "Skills"
        default: isFileSection ? "Files" : "Entries"
        }
    }

    private func fileRow(_ entry: AgentInstructionsProjection.Entry) -> some View {
        let path = entry.path.map(AgentInstructionsPresentation.displayPath)
        return Button {
            reading = AgentInstructionsReading(id: entry.id, title: entry.name ?? "Instructions", text: entry.text)
        } label: {
            TronSettingsRow(
                icon: nil,
                title: entry.name ?? "Instructions",
                subtitle: [path, "\(entry.text.count.formatted()) characters"].compactMap { $0 }.joined(separator: " · ")
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("agent-instructions-entry-\(entry.id)")
    }
}

private struct AgentInstructionsEntryRow: View {
    let entry: AgentInstructionsProjection.Entry
    let shared: AgentInstructionsProjection.Source?

    var body: some View {
        TronSettingsRow(icon: nil, title: entry.name ?? entry.text,
                        subtitle: entry.name == nil ? nil : entry.text, subtitleLineLimit: nil,
                        titleFont: entry.name == nil ? TronTypography.body
                            : TronTypography.sans(size: TronTypography.sizeBody, weight: .semibold),
                        footnote: attribution) { EmptyView() }
            .textSelection(.enabled)
    }

    private var attribution: String? {
        if !entry.tools.isEmpty { return "from \(entry.tools.joined(separator: ", "))" }
        return entry.source == .pi || entry.source == shared ? nil : AgentInstructionsPresentation.sourceDetail(entry.source)
    }
}

struct PreparedAgentInstructions: View {
    let instructions: String
    @Environment(AppModel.self) private var model
    @Environment(\.tronPresentationActivity) private var presentationActivity
    @State private var preparation = ChatDetailDocumentPreparation()

    var body: some View {
        Group {
            if let document = preparation.document, document.source == instructions {
                ScrollView {
                    TronMarkdownView(document: document, streaming: false)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(18)
                        .onChange(of: preparation.revision, initial: true) { _, _ in
                            preparation.mounted(record: record)
                        }
                }
            } else {
                TronSheetLoadingState(label: "Preparing instructions…", accent: .tronAccent)
            }
        }
        .task(id: PresentationActivityTaskID(
            source: instructions,
            presentationActive: presentationActivity.allowsPresentationPublication
        )) {
            let activity = presentationActivity
            await preparation.load(source: instructions, isCurrent: {
                presentationActivity == activity && activity.allowsPresentationPublication
            }, record: record)
        }
        .onDisappear { preparation.retire(record: record) }
    }

    private func record(_ message: String) {
        model.lifecycleRecordDiagnostic(
            event: "detail.preparation",
            message: "surface=agent-instructions \(message)"
        )
    }
}
