import Foundation

enum CommandLineToolsProbe {
    static let missingMessage = "Apple's Command Line Tools are missing. Go back to Before you install and install them."
    private static let xcodeSelectURL = URL(fileURLWithPath: "/usr/bin/xcode-select")

    static func isInstalled(
        xcodeSelect: URL = xcodeSelectURL,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) async -> Bool {
        guard await Subprocess.run(executable: xcodeSelect, arguments: ["-p"], policy: .observation).exitCode == 0 else {
            return false
        }
        let git = URL(fileURLWithPath: environment["TRON_GIT_PATH"] ?? "/usr/bin/git")
        return await Subprocess.run(executable: git, arguments: ["--version"], policy: .observation).exitCode == 0
    }

    static func install() async {
        _ = await Subprocess.run(executable: xcodeSelectURL, arguments: ["--install"], policy: .acceptedOperation)
    }
}
