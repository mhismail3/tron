import Foundation

enum ChatMCPWarning {
    static func copy(for message: String) -> (title: String, body: String)? {
        let lines = message.components(separatedBy: "\n")
        guard lines.first == "MCP servers need attention:", lines.last == "Run /mcp to fix." else { return nil }
        let problems = lines.dropFirst().dropLast()
        var issues: [(title: String, body: String)] = []
        var hasSetupIssue = false
        for line in problems {
            guard line.hasPrefix("  "), let separator = line.range(of: ": ") else { return nil }
            let server = line[..<separator.lowerBound].dropFirst(2)
            let service = serviceName(server)
            guard !service.isEmpty else { return nil }
            let reason = line[separator.upperBound...]
            if reason == "needs sign-in" {
                let action = server == "snaptrade-portfolio" ? "refresh your portfolio" : "use \(service)"
                issues.append(("Sign in to \(service)", "Tron needs you to sign in before it can \(action)."))
            } else if reason.hasPrefix("failed: ") {
                let impact = server == "snaptrade-portfolio" ? " It can’t refresh your portfolio right now." : ""
                issues.append(("\(service) unavailable", "Tron couldn’t connect to \(service).\(impact)"))
            } else if reason.hasSuffix(" only reachable from codemode (parameter names providers reject)") {
                let tools = problems.count > 1 ? "\(service) tools" : "tools"
                issues.append(("Some \(service) tools need code", "Tron can still use these \(tools) by running code."))
            } else if server == "config" {
                hasSetupIssue = true
            } else {
                return nil
            }
        }
        if hasSetupIssue {
            issues.append(("Service setup issue", "Tron couldn’t load some service settings. Affected services may be unavailable."))
        }
        guard issues.count > 1 else { return issues.first }
        return ("Service issues", issues.map(\.body).joined(separator: "\n\n"))
    }

    private static func serviceName(_ server: Substring) -> String {
        switch server {
        case "snaptrade-portfolio": "SnapTrade"
        case "google-gmail", "gmail": "Gmail"
        case "github": "GitHub"
        case "wordcraft": "WordCraft"
        default:
            server.split { !$0.isLetter && !$0.isNumber }
                .map { $0.prefix(1).uppercased() + $0.dropFirst() }
                .joined(separator: " ")
        }
    }
}
