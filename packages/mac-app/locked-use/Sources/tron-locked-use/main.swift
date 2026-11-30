import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import IOKit.pwr_mgt
import LockedUseCore
import Security
import ServiceManagement
import os

let home = "/Library/Application Support/Tron/LockedUse"
let disabledSwitch = home + "/disabled"
let auditPath = home + "/audit.log"
let marker = NSHomeDirectory() + "/Library/Application Support/Tron/locked-use-lease"
let pluginRequirement = "anchor apple and identifier \"com.apple.SecurityAgentHelper.arm64\""
let forbiddenEntitlements = ["com.apple.security.get-task-allow", "com.apple.security.cs.disable-library-validation",
                             "com.apple.security.cs.allow-dyld-environment-variables", "com.apple.security.cs.debugger"]
let csValid: UInt32 = 0x1, csGetTaskAllow: UInt32 = 0x4, csRuntime: UInt32 = 0x10000, csDebugged: UInt32 = 0x1000_0000
let log = Logger(subsystem: "com.tron.locked-use", category: "broker")

func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

typealias LockFunction = @convention(c) () -> Int32
let lockFunction: LockFunction? = {
    let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_NOW)
    return dlsym(handle, "SACLockScreenImmediate").map { unsafeBitCast($0, to: LockFunction.self) }
}()

func session() -> [String: Any] { CGSessionCopyCurrentDictionary() as? [String: Any] ?? [:] }

func console() -> Console {
    Console(screenLocked: (session()["CGSSessionScreenIsLocked"] as? Bool) == true, displayAsleep: CGDisplayIsAsleep(CGMainDisplayID()) != 0,
            windows: CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
}

func lockUntilLocked() -> Bool {
    for _ in 0..<40 {
        if console() == .locked { return true }
        _ = lockFunction?()
        usleep(50_000)
    }
    return console() == .locked
}

func watchdog() -> Never {
    signal(SIGPIPE, SIG_IGN)
    var armed = false
    let fire: (String) -> Never = { reason in
        if armed { log.notice("watchdog relock reason=\(reason, privacy: .public) locked=\(lockUntilLocked())") }
        exit(0)
    }
    signal(SIGTERM, SIG_IGN)
    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    term.setEventHandler { fire("sigterm") }
    term.resume()
    Thread.detachNewThread {
        while let line = readLine() {
            DispatchQueue.main.sync { armed = line == "ARM" }
        }
        DispatchQueue.main.async { fire("broker-gone") }
    }
    dispatchMain()
}

switch Invocation(arguments: CommandLine.arguments, launchdJob: getppid() == 1 ? ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] : nil) {
case .watchdog: watchdog()
case .broker: break
case nil:
    fputs("tron-locked-use runs only as the com.tron.locked-use launchd job; see packages/mac-app/docs/locked-use.md\n", stderr)
    exit(64)
}

func rootOwned(_ path: String) -> Bool {
    var info = stat()
    return lstat(path, &info) == 0 && info.st_uid == 0 && info.st_mode & 0o022 == 0
}

let configPath = home + "/config.plist"
func loadConfig() -> (requirement: String, label: String) {
    guard [(home as NSString).deletingLastPathComponent, home, configPath].allSatisfy(rootOwned),
          let config = NSDictionary(contentsOfFile: configPath) as? [String: String],
          let requirement = config["ClientRequirement"], let label = config["ClientLabel"] else {
        log.error("refusing: \(configPath, privacy: .public) is missing, malformed or not root-owned")
        exit(78)
    }
    return (requirement, label)
}
let (clientRequirement, clientLabel) = loadConfig()
let auditFD = open(auditPath, O_WRONLY | O_APPEND | O_CLOEXEC)

@discardableResult func audit(_ event: String) -> Bool {
    log.notice("\(event, privacy: .public)")
    let line = "\(ISO8601DateFormatter().string(from: Date())) \(event)\n"
    return auditFD >= 0 && line.withCString { write(auditFD, $0, strlen($0)) } == line.utf8.count && fsync(auditFD) == 0
}

func verify(_ token: audit_token_t, _ requirementText: String, strict: Bool) -> String? {
    var token = token
    let data = withUnsafeBytes(of: &token) { Data($0) }
    var code: SecCode?
    let guest = SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributeAudit: data] as CFDictionary, [], &code)
    guard guest == errSecSuccess, let code else { return "process-gone status=\(guest)" }
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(requirementText as CFString, [], &requirement) == errSecSuccess, let requirement else { return "requirement" }
    let validity = SecCodeCheckValidity(code, [], requirement)
    guard validity == errSecSuccess else { return "signature status=\(validity)" }
    guard strict else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(unsafeBitCast(code, to: SecStaticCode.self),
                                        SecCSFlags(rawValue: kSecCSDynamicInformation | kSecCSSigningInformation | kSecCSRequirementInformation), &info) == errSecSuccess,
          let info = info as? [String: Any], let status = (info[kSecCodeInfoStatus as String] as? NSNumber)?.uint32Value else { return "status" }
    guard status & (csValid | csRuntime) == csValid | csRuntime, status & (csGetTaskAllow | csDebugged) == 0 else {
        return String(format: "not-hardened flags=0x%x", status)
    }
    let entitlements = info[kSecCodeInfoEntitlementsDict as String] as? [String: Any] ?? [:]
    return forbiddenEntitlements.first { entitlements[$0] != nil }.map { "entitlement \($0)" }
}

func peerToken(_ fd: Int32) -> audit_token_t? {
    var token = audit_token_t()
    var length = socklen_t(MemoryLayout<audit_token_t>.size)
    guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0, length == MemoryLayout<audit_token_t>.size else { return nil }
    return token
}

func pid(of token: audit_token_t) -> pid_t { pid_t(bitPattern: token.val.5) }

func clientJobPID() -> pid_t? {
    guard let job = SMJobCopyDictionary(kSMDomainUserLaunchd, clientLabel as CFString)?.takeRetainedValue() as? [String: Any],
          let pid = job["PID"] as? Int else { return nil }
    return pid_t(pid)
}

func send(_ fd: Int32, _ text: String) { _ = (text + "\n").withCString { write(fd, $0, strlen($0)) } }

typealias ActivateSocket = @convention(c) (UnsafePointer<CChar>, UnsafeMutablePointer<UnsafeMutablePointer<Int32>?>, UnsafeMutablePointer<Int>) -> Int32
func activatedSocket(_ name: String) -> Int32 {
    var fds: UnsafeMutablePointer<Int32>?
    var count = 0
    let activate = unsafeBitCast(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "launch_activate_socket"), to: ActivateSocket.self)
    guard activate(name, &fds, &count) == 0, count == 1, let fds else { audit("launchd socket \(name) unavailable"); exit(78) }
    let fd = fds[0]
    free(fds)
    guard listen(fd, 16) == 0 else { audit("listen \(name) failed errno=\(errno)"); exit(78) }
    _ = fcntl(fd, F_SETFL, O_NONBLOCK)
    return fd
}

final class Cover {
    private var displays: Set<CGDirectDisplayID> = []

    static func online() -> Set<CGDirectDisplayID> {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        CGGetOnlineDisplayList(32, &ids, &count)
        return Set(ids.prefix(Int(count)))
    }

    func apply(_ on: Bool) {
        guard on else { displays = []; CGDisplayRestoreColorSyncSettings(); return }
        displays = Self.online()
        _ = refresh()
    }

    func refresh() -> Bool {
        guard !displays.isEmpty else { return true }
        let black = [CGGammaValue](repeating: 0, count: 2)
        for id in displays { CGSetDisplayTransferByTable(id, 2, black, black, black) }
        return Self.online() == displays
    }
}

final class Watchdog {
    private var pid: pid_t = 0
    private var input: Int32 = -1
    private var exitWatch: DispatchSourceProcess?
    private(set) var armed = false
    var exited: (() -> Void)?

    func start() {
        var fds: [Int32] = [0, 0]
        guard pipe(&fds) == 0 else { audit("watchdog pipe failed errno=\(errno)"); return }
        _ = fcntl(fds[1], F_SETFD, FD_CLOEXEC)
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        posix_spawn_file_actions_adddup2(&actions, fds[0], 0)
        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT))
        var child: pid_t = 0
        let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
        let argv: [UnsafeMutablePointer<CChar>?] = [strdup(path), strdup("watchdog"), nil]
        let status = posix_spawn(&child, path, &actions, &attributes, argv, nil)
        argv.forEach { free($0) }
        posix_spawn_file_actions_destroy(&actions)
        posix_spawnattr_destroy(&attributes)
        Darwin.close(fds[0])
        guard status == 0 else { Darwin.close(fds[1]); audit("watchdog spawn failed status=\(status)"); return }
        pid = child
        input = fds[1]
        let watch = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
        watch.setEventHandler { [weak self] in self?.died(child) }
        watch.resume()
        exitWatch = watch
        if armed { set(true) }
    }

    var alive: Bool { pid > 0 && kill(pid, 0) == 0 }

    func set(_ value: Bool) {
        armed = value
        guard input >= 0 else { return }
        _ = (value ? "ARM\n" : "DISARM\n").withCString { write(input, $0, strlen($0)) }
    }

    private func died(_ child: pid_t) {
        guard child == pid else { return }
        var status: Int32 = 0
        waitpid(child, &status, 0)
        exitWatch?.cancel()
        Darwin.close(input)
        pid = 0
        input = -1
        audit("watchdog exited status=\(status)")
        exited?()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.start() }
    }
}

final class Client {
    let id: Int
    let fd: Int32
    var verified: pid_t?
    var buffer = Data()
    var source: DispatchSourceRead?
    var exitWatch: DispatchSourceProcess?
    init(id: Int, fd: Int32) { self.id = id; self.fd = fd }
}

final class Broker {
    let machine = LeaseMachine(epochMs: nowMs())
    let cover = Cover()
    let watchdog = Watchdog()
    var clients: [Int: Client] = [:]
    var nextClient = 1
    var tap: CFMachPort?
    var tapSource: CFRunLoopSource?
    var ticks = 0

    func run(_ effects: [Effect]) {
        for effect in effects {
            switch effect {
            case .cover:
                FileManager.default.createFile(atPath: marker, contents: Data())
                watchdog.set(true)
                if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
                cover.apply(true)
            case .wake: wake()
            case .answerPlugin: break
            case let .reply(id, text): if let client = clients[id] { send(client.fd, text) }
            case let .close(id): close(id)
            case .relock: _ = lockFunction?()
            case .uncover:
                if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
                cover.apply(false)
                watchdog.set(false)
                unlink(marker)
            case let .audit(event): audit(event)
            }
        }
    }

    func unavailable() -> String? {
        if access(disabledSwitch, F_OK) == 0 { return "disabled" }
        if auditFD < 0 { return "audit-unavailable" }
        if !watchdog.alive { return "watchdog-unavailable" }
        if lockFunction == nil { return "lock-unavailable" }
        if tap == nil { watchInput() }
        if tap == nil || !CGPreflightPostEventAccess() { return "permission" }
        if (session()["kCGSSessionOnConsoleKey"] as? Bool) != true { return "not-on-console" }
        return nil
    }

    func wake() {
        DispatchQueue.global(qos: .userInteractive).async {
            var assertion: IOPMAssertionID = 0
            IOPMAssertionDeclareUserActivity("Tron Locked use" as CFString, kIOPMUserActiveLocal, &assertion)
            let deadline = Date().addingTimeInterval(5)
            func press(_ key: CGKeyCode) {
                for down in [true, false] { CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down)?.post(tap: .cghidEventTap) }
            }
            while Date() < deadline, DispatchQueue.main.sync(execute: { self.machine.awaitingPlugin }) {
                press(56)
                usleep(150_000)
                if console() == .locked, DispatchQueue.main.sync(execute: { self.machine.awaitingPlugin }) { press(36) }
                usleep(600_000)
            }
            IOPMAssertionRelease(assertion)
        }
    }

    func watchInput() {
        let mask = [CGEventType.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
                    .otherMouseDown, .otherMouseUp, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .scrollWheel]
            .reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        tap = CGEvent.tapCreate(tap: .cghidEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, info in
            let broker = Unmanaged<Broker>.fromOpaque(info!).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let tap = broker.tap, broker.machine.covered { CGEvent.tapEnable(tap: tap, enable: true) }
                broker.run(broker.machine.stop("input-watch-interrupted", nowMs: nowMs()))
                return nil
            }
            guard broker.machine.covered, event.getIntegerValueField(.eventSourceUnixProcessID) == 0 else { return Unmanaged.passUnretained(event) }
            broker.run(broker.machine.physicalInput(nowMs: nowMs(), kind: "type=\(type.rawValue)"))
            return nil
        }, userInfo: Unmanaged.passUnretained(self).toOpaque())
        guard let tap else { return }
        CGEvent.tapEnable(tap: tap, enable: false)
        tapSource = CFMachPortCreateRunLoopSource(nil, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), tapSource, .commonModes)
    }

    func tick() {
        guard machine.covered else { return }
        let now = nowMs()
        run(machine.observed(console(), nowMs: now))
        run(machine.tick(nowMs: now))
        ticks += 1
        if ticks % 4 == 0, !cover.refresh() { run(machine.stop("displays-changed", nowMs: now)) }
    }

    func accept(_ listener: Int32) {
        let fd = Darwin.accept(listener, nil, nil)
        guard fd >= 0 else { return }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        let client = Client(id: nextClient, fd: fd)
        nextClient += 1
        clients[client.id] = client
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler { self.readable(client) }
        source.resume()
        client.source = source
    }

    func readable(_ client: Client) {
        var bytes = [UInt8](repeating: 0, count: 2048)
        let count = read(client.fd, &bytes, bytes.count)
        if count == 0 || (count < 0 && errno != EAGAIN) {
            run(machine.ended(connection: client.id, reason: "client-closed", nowMs: nowMs()))
            close(client.id)
            return
        }
        guard count > 0 else { return }
        client.buffer.append(contentsOf: bytes[0..<count])
        while let newline = client.buffer.firstIndex(of: 10) {
            let line = String(decoding: client.buffer[client.buffer.startIndex..<newline], as: UTF8.self)
            client.buffer.removeSubrange(client.buffer.startIndex...newline)
            handle(client, line)
            guard clients[client.id] != nil else { return }
        }
        if client.buffer.count > 1024 { refuse(client, "bad-request") }
    }

    func refuse(_ client: Client, _ reason: String) {
        audit("refuse connection=\(client.id) reason=\(reason)")
        send(client.fd, "DENY \(reason)")
        run(machine.ended(connection: client.id, reason: "client-refused", nowMs: nowMs()))
        close(client.id)
    }

    func handle(_ client: Client, _ line: String) {
        guard let token = peerToken(client.fd) else { refuse(client, "token"); return }
        let writer = pid(of: token)
        if let verified = client.verified, verified != writer { refuse(client, "writer-changed pid=\(writer)"); return }
        let words = line.split(separator: " ", maxSplits: 1).map(String.init)
        switch words.first {
        case "GRANT" where words.count == 2:
            if client.verified == nil {
                if let failure = verify(token, clientRequirement, strict: true) { refuse(client, "signature \(failure) pid=\(writer)"); return }
                guard writer == clientJobPID() else { refuse(client, "not-the-gateway-job pid=\(writer)"); return }
                client.verified = writer
                let exitWatch = DispatchSource.makeProcessSource(identifier: writer, eventMask: .exit, queue: .main)
                exitWatch.setEventHandler {
                    self.run(self.machine.ended(connection: client.id, reason: "client-exited", nowMs: nowMs()))
                    self.close(client.id)
                }
                exitWatch.resume()
                client.exitWatch = exitWatch
            }
            machine.unavailable = unavailable()
            let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: CGEventType(rawValue: ~0)!)
            run(machine.request(connection: client.id, grant: words[1], console: console(), hidIdleMs: Int64(idle * 1000), nowMs: nowMs()))
        case "BUSY" where client.verified != nil: machine.activity(connection: client.id, busy: true, nowMs: nowMs())
        case "IDLE" where client.verified != nil: machine.activity(connection: client.id, busy: false, nowMs: nowMs())
        case "END" where client.verified != nil:
            let effects = machine.ended(connection: client.id, reason: "task-end", nowMs: nowMs())
            if effects.isEmpty { close(client.id) } else { run(effects) }
        default: refuse(client, "bad-request")
        }
    }

    func close(_ id: Int) {
        guard let client = clients.removeValue(forKey: id) else { return }
        client.exitWatch?.cancel()
        client.source?.cancel()
        shutdown(client.fd, SHUT_RDWR)
        Darwin.close(client.fd)
    }

    func servePlugin(_ listener: Int32) {
        let fd = Darwin.accept(listener, nil, nil)
        guard fd >= 0 else { return }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK)
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        Thread.detachNewThread {
            defer { Darwin.close(fd) }
            var bytes = [UInt8](repeating: 0, count: 16)
            let count = read(fd, &bytes, bytes.count)
            guard count == 7, String(decoding: bytes[0..<7], as: UTF8.self) == "UNLOCK\n" else { return }
            guard let token = peerToken(fd) else { return }
            if let failure = verify(token, pluginRequirement, strict: false) {
                audit("plugin peer rejected \(failure) pid=\(pid(of: token))")
                send(fd, "DENY")
                return
            }
            let allow = DispatchQueue.main.sync { () -> Bool in
                let effects = self.machine.pluginAsked(nowMs: nowMs())
                self.run(effects)
                return effects.contains(.answerPlugin(true))
            }
            send(fd, allow ? "ALLOW" : "DENY")
        }
    }
}

signal(SIGPIPE, SIG_IGN)
try? FileManager.default.createDirectory(atPath: (marker as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
let broker = Broker()
if access(marker, F_OK) == 0 {
    let locked = lockUntilLocked()
    audit("stale lease after a crash; relocked=\(locked)")
    if locked { unlink(marker); broker.machine.recoveredLease(nowMs: nowMs()) }
}
broker.watchdog.exited = { broker.run(broker.machine.stop("watchdog-exited", nowMs: nowMs())) }
broker.watchdog.start()
if !AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary) { audit("waiting for the Accessibility grant") }
broker.watchInput()
let pluginListener = activatedSocket("Plugin")
let clientListener = activatedSocket("Client")
let pluginAccept = DispatchSource.makeReadSource(fileDescriptor: pluginListener, queue: .main)
pluginAccept.setEventHandler { broker.servePlugin(pluginListener) }
pluginAccept.resume()
let clientAccept = DispatchSource.makeReadSource(fileDescriptor: clientListener, queue: .main)
clientAccept.setEventHandler { broker.accept(clientListener) }
clientAccept.resume()
let timer = DispatchSource.makeTimerSource(queue: .main)
timer.schedule(deadline: .now(), repeating: .milliseconds(50))
timer.setEventHandler { broker.tick() }
timer.resume()
signal(SIGTERM, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler {
    broker.run(broker.machine.stop("sigterm", nowMs: nowMs()))
    if broker.machine.covered, lockUntilLocked() { broker.run(broker.machine.observed(.locked, nowMs: nowMs())) }
    exit(0)
}
term.resume()
audit("serving label=\(clientLabel) requirement=\(clientRequirement)")
CFRunLoopRun()
