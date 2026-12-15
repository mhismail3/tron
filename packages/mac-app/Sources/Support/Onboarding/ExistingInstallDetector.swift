import Foundation
import ServiceManagement

enum ExistingInstallDetector {
    static func detect(
        helperBundle: URL = TronPaths.serverHelperBundle(profile: .stable),
        helperBinary: URL = TronPaths.serverHelperBinary(profile: .stable),
        plistPath: URL = TronPaths.launchAgentPlistPath(profile: .stable),
        bundleVersionResolver: @Sendable (URL) -> String? = ExistingInstallDetector.readMarketingVersion,
        bundleSignatureProblemResolver: @Sendable (URL) async -> String? = { await ExistingInstallDetector.bundleSignatureProblem(of: $0) },
        gatewayPayloadProblemResolver: @Sendable () -> String? = { nil },
        serviceStatusResolver: @Sendable () -> ServiceRegistrationStatus = { ExistingInstallDetector.serviceStatus() }
    ) async -> ExistingInstallStatus {
        let fm = FileManager.default
        let hasHelper = fm.fileExists(atPath: helperBundle.path)
        let hasBinary = fm.fileExists(atPath: helperBinary.path)
        let hasPlist = fm.fileExists(atPath: plistPath.path)
        let helperName = helperBundle.lastPathComponent

        guard hasHelper else {
            return hasPlist ? .partial(reason: "\(helperName) is missing from the application bundle") : .none
        }
        guard hasBinary else {
            return .partial(reason: "\(helperName) is missing its tron executable")
        }
        guard hasPlist else {
            return .partial(reason: "Bundled LaunchAgent plist is missing")
        }
        if let problem = await bundleSignatureProblemResolver(helperBundle) {
            return .partial(reason: problem)
        }
        if let problem = gatewayPayloadProblemResolver() {
            return .partial(reason: problem)
        }

        switch serviceStatusResolver() {
        case .enabled:
            return .registered(version: bundleVersionResolver(helperBundle))
        case .requiresApproval:
            return .requiresApproval
        case .notRegistered:
            return .none
        case .notFound:
            return .partial(reason: "macOS cannot find the bundled Tron Agent Login Item")
        case .unknown(let message):
            return .partial(reason: message)
        }
    }

    enum ServiceRegistrationStatus: Equatable, Sendable {
        case enabled
        case requiresApproval
        case notRegistered
        case notFound
        case unknown(String)
    }

    static func serviceStatus(label: String = TronGatewayProfile.stable.launchAgentLabel) -> ServiceRegistrationStatus {
        let service = SMAppService.agent(plistName: "\(label).plist")
        switch service.status {
        case .enabled:
            return .enabled
        case .requiresApproval:
            return .requiresApproval
        case .notRegistered:
            return .notRegistered
        case .notFound:
            return .notFound
        @unknown default:
            return .unknown("Tron Agent registration is in an unknown state")
        }
    }

    static func validateNativeHost(
        bundle: URL = TronPaths.nativeHostBundle,
        executable: URL = TronPaths.nativeHostExecutable,
        signatureProblemResolver: (@Sendable (URL) async -> String?)? = nil
    ) async -> String? {
        guard FileManager.default.fileExists(atPath: bundle.path) else {
            return "The bundled Tron Native Host is missing. Reinstall Tron.app."
        }
        guard FileManager.default.isExecutableFile(atPath: executable.path) else {
            return "The bundled Tron Native Host executable is missing or not executable. Reinstall Tron.app."
        }
        if let signatureProblemResolver { return await signatureProblemResolver(bundle) }
        return await bundleSignatureProblem(of: bundle, expectedBundleIdentifier: NativeHostTrust.bundleIdentifier)
    }

    static func validateBundledHelper(
        helperBundle: URL = TronPaths.serverHelperBundle(profile: .stable),
        helperBinary: URL = TronPaths.serverHelperBinary(profile: .stable),
        plistPath: URL = TronPaths.launchAgentPlistPath(profile: .stable),
        profile: TronGatewayProfile = .stable,
        signatureProblemResolver: (@Sendable (URL) async -> String?)? = nil
    ) async -> String? {
        let fm = FileManager.default
        let helperName = helperBundle.lastPathComponent
        guard fm.fileExists(atPath: helperBundle.path) else {
            return "\(helperName) is missing from the application bundle."
        }
        guard fm.fileExists(atPath: helperBinary.path) else {
            return "\(helperName) is missing its tron executable."
        }
        guard fm.fileExists(atPath: plistPath.path) else {
            return "The bundled LaunchAgent plist is missing."
        }
        if let signatureProblemResolver {
            return await signatureProblemResolver(helperBundle)
        }
        return await bundleSignatureProblem(of: helperBundle, expectedBundleIdentifier: profile.launchAgentLabel)
    }

    static func validateGatewayPayload() -> String? {
        if case .failure(let error) = GatewayPayloadValidator.validate(payloadRoot: TronPaths.gatewayPayloadRoot) {
            return "The bundled Gateway payload failed canonical validation: \(error)"
        }
        return nil
    }

    static func launchAgentPlistIsCurrent(
        plistPath: URL = TronPaths.launchAgentPlistPath(profile: .stable),
        label: String = TronGatewayProfile.stable.launchAgentLabel,
        port: Int = TronGatewayProfile.stable.port,
        bundleProgram expectedBundleProgram: String = TronPaths.serverHelperBundleProgram(profile: .stable),
        environmentVariables expectedEnvironmentVariables: [String: String] = TronPaths.launchAgentEnvironmentVariables(profile: .stable),
        associatedBundleIDs expectedAssociatedBundleIDs: [String] = TronPaths.associatedWrapperBundleIDs(profile: .stable)
    ) -> Bool {
        guard let data = try? Data(contentsOf: plistPath),
              let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
              let plistLabel = plist["Label"] as? String,
              let bundleProgram = plist["BundleProgram"] as? String,
              let args = plist["ProgramArguments"] as? [String],
              let runAtLoad = plist["RunAtLoad"] as? Bool,
              let environmentVariables = plist["EnvironmentVariables"] as? [String: String],
              let associatedBundleIDs = plist["AssociatedBundleIdentifiers"] as? [String] else {
            return false
        }
        let successfulExitDoesNotRelaunch = (plist["KeepAlive"] as? [String: Any])?["SuccessfulExit"] as? Bool == false
        return plistLabel == label
            && bundleProgram == expectedBundleProgram
            && args == ["tron", "--host", "tailscale", "--port", "\(port)"]
            && runAtLoad
            && successfulExitDoesNotRelaunch
            && environmentVariables == expectedEnvironmentVariables
            && associatedBundleIDs == expectedAssociatedBundleIDs
    }

    static func launchAgentPlistIsCurrent(
        profile: TronGatewayProfile,
        plistPath: URL? = nil
    ) -> Bool {
        launchAgentPlistIsCurrent(
            plistPath: plistPath ?? TronPaths.launchAgentPlistPath(profile: profile),
            label: profile.launchAgentLabel,
            port: profile.port,
            bundleProgram: TronPaths.serverHelperBundleProgram(profile: profile),
            environmentVariables: TronPaths.launchAgentEnvironmentVariables(profile: profile),
            associatedBundleIDs: TronPaths.associatedWrapperBundleIDs(profile: profile)
        )
    }

    static func readMarketingVersion(of bundle: URL) -> String? {
        let infoPlistURL = bundle.appendingPathComponent("Contents/Info.plist", isDirectory: false)
        guard let data = try? Data(contentsOf: infoPlistURL),
              let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any] else {
            return nil
        }
        return plist["CFBundleShortVersionString"] as? String
    }

    static func bundleSignatureProblem(
        of bundle: URL,
        expectedBundleIdentifier: String = TronGatewayProfile.stable.launchAgentLabel,
        run: @Sendable (URL, [String], Subprocess.Policy) async -> ProcessResult = Subprocess.run
    ) async -> String? {
        let helperName = bundle.lastPathComponent
        let executable = URL(fileURLWithPath: "/usr/bin/codesign")
        let verification = await run(executable, ["--verify", "--deep", "--strict", "--verbose=2", bundle.path], .observation)
        guard verification.exitCode >= 0 else {
            return "\(helperName) is present but its code signature could not be checked"
        }
        guard verification.exitCode == 0 else {
            return "\(helperName) is present but its code signature is invalid"
        }
        let identity = await run(executable, ["-dv", "--verbose=4", bundle.path], .observation)
        guard identity.exitCode >= 0 else {
            return "\(helperName) is present but its code signature identity could not be checked"
        }
        guard identity.exitCode == 0 else {
            return "\(helperName) is present but its code signature identity is invalid"
        }
        return codeSignatureIdentityProblem(
            identity.stdout + "\n" + identity.stderr,
            expectedBundleIdentifier: expectedBundleIdentifier,
            helperName: helperName
        )
    }

    static let reinstallInstruction = "This copy of Tron is damaged, so macOS won't start it. Download Tron again, drag it into Applications to replace this copy, then open it."

    static func codeSignatureIdentityProblem(
        _ identityText: String,
        expectedBundleIdentifier: String = TronGatewayProfile.stable.launchAgentLabel,
        helperName: String = "\(TronGatewayProfile.stable.agentBundleName).app"
    ) -> String? {
        let lines = identityText.split(whereSeparator: \.isNewline)
        func uniqueValue(_ key: String) -> String? {
            let prefix = key + "="
            let matches = lines.filter { $0.hasPrefix(prefix) }
            guard matches.count == 1 else { return nil }
            return String(matches[0].dropFirst(prefix.count))
        }
        guard uniqueValue("Identifier") == expectedBundleIdentifier else {
            return "\(helperName) is present but its code signature is not bound to \(expectedBundleIdentifier)"
        }
        if lines.contains("Signature=adhoc") || uniqueValue("TeamIdentifier") == "not set" {
            #if DEBUG
            return "\(helperName) is ad-hoc signed. Build Debug with Apple Development signing so macOS can launch the Login Item."
            #else
            return reinstallInstruction
            #endif
        }
        guard let team = uniqueValue("TeamIdentifier"), !team.trimmingCharacters(in: .whitespaces).isEmpty else {
            return "\(helperName) is present but its code signature team identity could not be checked"
        }
        return nil
    }
}
