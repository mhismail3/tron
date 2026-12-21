import CoreVideo
import Foundation
import notify
@testable import TronMobile
@testable import TronMobileCore
import CoreMedia
import XCTest

@MainActor
final class DeviceCapabilityHostTests: XCTestCase {
    @MainActor private final class Phone {
        var opened: [URL] = []
        var sent: [(String, [String: JSONValue])] = []
        var connected = true
        var now = Date(timeIntervalSince1970: 1_000)
        var opens = true
        var captures = 0
        var duringCapture: (() -> Void)?
        var beforeSend: (() -> Void)?
        let defaults = UserDefaults(suiteName: "DeviceCapabilityHostTests-\(UUID().uuidString)")!
    }

    private func host(_ phone: Phone) -> DeviceCapabilityHost {
        DeviceCapabilityHost(
            send: { method, params in
                guard phone.connected else { throw GatewayFailure(code: "disconnected", message: "offline", retryable: true, details: nil) }
                phone.sent.append((method, params.objectValue ?? [:]))
            },
            open: { url in phone.opened.append(url); return phone.opens },
            capture: { phone.captures += 1; phone.duringCapture?(); return ("image/jpeg", Data([0xFF, 0xD8, 0xFF])) },
            defaults: phone.defaults,
            now: { phone.now }
        )
    }

    private func receive(_ host: DeviceCapabilityHost, _ phone: Phone, _ invoke: DeviceInvoke) async {
        await host.receive(invoke) { params, check in
            phone.beforeSend?()
            guard check() else { return }
            guard phone.connected else { throw GatewayFailure(code: "disconnected", message: "offline", retryable: true, details: nil) }
            phone.sent.append(("device.result", params.objectValue ?? [:]))
        }.value
    }

    private func invoke(_ id: String, _ phone: Phone, name: String = "Toggle Dark Mode & More", input: String? = nil, seconds: TimeInterval = 60) -> DeviceInvoke {
        var entries: [(String, JsonValue)] = [("name", .string(name))]
        if let input { entries.append(("input", .string(input))) }
        return DeviceInvoke(invocationId: id, capabilityId: "shortcut.run", input: WireMap(entries),
                            deadline: GatewayTimestamp.preciseString(from: phone.now.addingTimeInterval(seconds)))
    }

    private func callback(_ opened: URL, _ key: String, _ appended: String) throws -> URL {
        let items = try XCTUnwrap(URLComponents(url: opened, resolvingAgainstBaseURL: false)?.queryItems)
        let base = try XCTUnwrap(items.first { $0.name == key }?.value)
        return try XCTUnwrap(URL(string: base + appended))
    }

    private func fire(_ host: DeviceCapabilityHost, _ url: URL) async throws {
        let consumed = await host.callback(url)
        XCTAssertTrue(consumed)
    }

    private func results(_ phone: Phone) -> [[String: JSONValue]] {
        phone.sent.filter { $0.0 == "device.result" }.map(\.1)
    }

    func testRunsTheNamedShortcutOnceAndReturnsItsTextOutput() async throws {
        let phone = Phone()
        let host = host(phone)
        await host.connected(appBuild: "8")
        XCTAssertEqual(phone.sent.first?.0, "device.manifest")
        XCTAssertEqual(phone.sent.first?.1["capabilities"], JSONValue.array([.string("shortcut.list"), .string("shortcut.run")]))

        await receive(host, phone, invoke("inv-1", phone, input: "a+b=c"))
        await receive(host, phone, invoke("inv-1", phone, input: "a+b=c"))
        XCTAssertEqual(phone.opened.count, 1, "a repeated invoke never runs twice")
        let opened = try XCTUnwrap(phone.opened.first)
        let items = try XCTUnwrap(URLComponents(url: opened, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(opened.scheme, "shortcuts")
        XCTAssertEqual(items.first { $0.name == "name" }?.value, "Toggle Dark Mode & More")
        XCTAssertEqual(items.first { $0.name == "text" }?.value, "a+b=c")

        try await fire(host, try callback(opened, "x-success", "&result=Dark%20mode%20is%20on"))
        try await fire(host, try callback(opened, "x-success", "&result=again"))
        XCTAssertEqual(results(phone).count, 1, "one invocation is answered once")
        XCTAssertEqual(results(phone).first?["invocationId"]?.stringValue, "inv-1")
        XCTAssertEqual(results(phone).first?["outcome"]?.stringValue, "ok")
        XCTAssertEqual(results(phone).first?["text"]?.stringValue, "Dark mode is on")
    }

    func testNoOutputErrorAndCancelAreReportedHonestly() async throws {
        let phone = Phone()
        let host = host(phone)
        await receive(host, phone, invoke("quiet", phone))
        try await fire(host, try callback(phone.opened[0], "x-success", ""))
        await receive(host, phone, invoke("broken", phone))
        try await fire(host, try callback(phone.opened[1], "x-error", "&errorMessage=No%20such%20shortcut"))
        await receive(host, phone, invoke("cancelled", phone))
        try await fire(host, try callback(phone.opened[2], "x-cancel", ""))
        XCTAssertEqual(results(phone).map { $0["outcome"]?.stringValue }, ["ok", "error", "refused"])
        XCTAssertNil(results(phone)[0]["text"], "no output is reported as absent text, never invented")
        XCTAssertEqual(results(phone)[1]["text"]?.stringValue, "No such shortcut")
    }

    func testNeverRunsOrAnswersAfterTheDeadline() async throws {
        let phone = Phone()
        let host = host(phone)
        await receive(host, phone, invoke("late", phone, seconds: -1))
        XCTAssertEqual(phone.opened, [], "an invoke already past its deadline never runs")

        await receive(host, phone, invoke("slow", phone, seconds: 5))
        let opened = try XCTUnwrap(phone.opened.first)
        phone.now = phone.now.addingTimeInterval(6)
        try await fire(host, try callback(opened, "x-success", "&result=too%20late"))
        XCTAssertEqual(results(phone).count, 0, "a result after the deadline is never sent")
        await receive(host, phone, invoke("next", phone))
        XCTAssertEqual(phone.opened.count, 2, "an expired run does not block the next one")
    }

    func testResultFromABackgroundedRoundTripIsSentAfterReconnectOnlyWithinTheDeadline() async throws {
        let phone = Phone()
        let host = host(phone)
        await receive(host, phone, invoke("away", phone, seconds: 30))
        phone.connected = false
        try await fire(host, try callback(phone.opened[0], "x-success", "&result=done"))
        XCTAssertEqual(results(phone).count, 0)
        phone.connected = true
        await host.connected(appBuild: "8")
        XCTAssertEqual(results(phone).map { $0["text"]?.stringValue }, ["done"])

        await receive(host, phone, invoke("expired", phone, seconds: 30))
        phone.connected = false
        try await fire(host, try callback(phone.opened[1], "x-success", "&result=done"))
        phone.now = phone.now.addingTimeInterval(31)
        phone.connected = true
        await host.connected(appBuild: "8")
        XCTAssertEqual(results(phone).count, 1, "a held result is dropped at its deadline")
    }

    func testUnrelatedLinksAreNotCallbacksAndAFailedOpenIsAnError() async throws {
        let phone = Phone()
        let host = host(phone)
        let unrelated = await host.callback(try XCTUnwrap(URL(string: "tron://pair?host=x")))
        XCTAssertFalse(unrelated)
        phone.opens = false
        await receive(host, phone, invoke("closed", phone))
        XCTAssertEqual(results(phone).first?["outcome"]?.stringValue, "error")
    }

    func testScreenCaptureIsListedAndRunOnlyWhileTheToggleIsOn() async throws {
        let phone = Phone()
        let host = host(phone)
        let capture = { (id: String) in
            DeviceInvoke(invocationId: id, capabilityId: "screen.capture", input: WireMap([]),
                         deadline: GatewayTimestamp.preciseString(from: phone.now.addingTimeInterval(15)))
        }
        await host.connected(appBuild: "8")
        XCTAssertEqual(phone.sent.last?.1["capabilities"], JSONValue.array([.string("shortcut.list"), .string("shortcut.run")]))
        await receive(host, phone, capture("off"))
        XCTAssertEqual(phone.captures, 0, "nothing is captured while the toggle is off")
        XCTAssertEqual(results(phone).last?["outcome"]?.stringValue, "refused")
        XCTAssertNil(results(phone).last?["image"])

        host.screenCaptureAllowed = true
        XCTAssertTrue(DeviceCapabilityHost(send: { _, _ in }, open: { _ in false }, capture: { nil }, defaults: phone.defaults).screenCaptureAllowed,
                      "the toggle is stored on the device")
        await host.connected(appBuild: "8")
        XCTAssertEqual(phone.sent.last { $0.0 == "device.manifest" }?.1["capabilities"],
                       JSONValue.array([.string("shortcut.list"), .string("shortcut.run"), .string("screen.capture")]))
        await receive(host, phone, capture("on"))
        XCTAssertEqual(phone.captures, 1)
        XCTAssertEqual(results(phone).last?["outcome"]?.stringValue, "ok")
        XCTAssertEqual(results(phone).last?["image"], JSONValue.object(["mimeType": .string("image/jpeg"), "data": .string("/9j/")]))

        host.screenCaptureAllowed = false
        await receive(host, phone, capture("late"))
        XCTAssertEqual(phone.captures, 1, "an invoke after the toggle went off is refused on the device")
        XCTAssertEqual(results(phone).last?["outcome"]?.stringValue, "refused")

        host.screenCaptureAllowed = true
        phone.duringCapture = {
            host.screenCaptureAllowed = false
            host.screenCaptureAllowed = true
        }
        await receive(host, phone, capture("regranted"))
        phone.duringCapture = nil
        XCTAssertEqual(results(phone).compactMap { $0["image"] }.count, 1, "regrant cannot authorize an older picture")

        phone.beforeSend = {
            host.screenCaptureAllowed = false
            host.screenCaptureAllowed = true
        }
        await receive(host, phone, capture("queued"))
        phone.beforeSend = nil
        XCTAssertEqual(results(phone).compactMap { $0["image"] }.count, 1, "a queued write still checks the original grant")

        phone.connected = false
        await receive(host, phone, capture("disconnected"))
        phone.connected = true
        await host.connected(appBuild: "8")
        XCTAssertEqual(results(phone).compactMap { $0["image"] }.count, 1, "a reconnect must not deliver a held picture")
        await receive(host, phone, capture("fresh"))
        XCTAssertEqual(results(phone).last?["invocationId"]?.stringValue, "fresh")
        XCTAssertNotNil(results(phone).last?["image"])
    }

    func testBroadcastGrantCannotFollowReissueOrReplacement() throws {
        let store = ScreenBroadcastPassStore(accessGroup: "MYGKXH6TY4.com.tron.mobile.testhost")
        let pass = ScreenBroadcastPass(profile: GatewayProfile(id: "synthetic", label: "Fixture", host: "localhost",
                                                             port: 9847, machineId: "fixture"), token: UUID().uuidString)
        try store.regrant()
        defer { XCTAssertNoThrow(try store.regrant()) }
        XCTAssertNil(ScreenBroadcastGrant(store: store))
        try store.insert(pass)
        let first = try XCTUnwrap(ScreenBroadcastGrant(store: store))
        XCTAssertTrue(first.admit { true })
        try store.remove()
        try store.insert(pass)
        XCTAssertFalse(first.admit { true }, "identical credentials reissued after off are a different grant")
        let second = try XCTUnwrap(ScreenBroadcastGrant(store: store))
        XCTAssertTrue(second.admit { true })
        try store.remove()
        try store.insert(ScreenBroadcastPass(profile: pass.profile, token: UUID().uuidString))
        XCTAssertFalse(second.admit { XCTFail("replaced pass must not submit queued bytes"); return true })
        let last = try XCTUnwrap(ScreenBroadcastGrant(store: store))
        XCTAssertEqual(notify_post(store.notification), UInt32(NOTIFY_STATUS_OK))
        XCTAssertFalse(last.admit { true }, "a revoke signal invalidates a running broadcast even while the old item remains")
        XCTAssertFalse(last.admit { true })
        let fresh = try XCTUnwrap(ScreenBroadcastGrant(store: store))
        XCTAssertTrue(fresh.admit { true }, "a past signal is not a durable revocation for a new extension")
        try store.deny()
        XCTAssertNotNil(try store.read(), "the old credential is still present")
        XCTAssertNil(ScreenBroadcastGrant(store: store), "a fresh extension must honor durable denial before deletion")
        XCTAssertFalse(fresh.admit { true }, "the retained pass cannot submit after denial")
        fresh.retire()
        XCTAssertFalse(fresh.admit { true })
        let inaccessible = ScreenBroadcastPassStore(accessGroup: "unentitled.\(UUID().uuidString)")
        XCTAssertThrowsError(try inaccessible.deny())
        XCTAssertThrowsError(try inaccessible.isDenied())
        XCTAssertThrowsError(try inaccessible.remove())
        XCTAssertThrowsError(try inaccessible.regrant())
        XCTAssertNil(ScreenBroadcastGrant(store: inaccessible))
    }

    func testPrivateControlOfAnyVariantPausesEveryBroadcastAndCachedFramesNeverOutliveIt() async throws {
        let group = "MYGKXH6TY4.com.tron.mobile.testhost"
        let alpha = ScreenBroadcastPassStore(accessGroup: group, owner: "variant.alpha.\(UUID().uuidString)")
        let beta = ScreenBroadcastPassStore(accessGroup: group, owner: "variant.beta.\(UUID().uuidString)")
        let forget = {
            for service in ["com.tron.mobile.screen-broadcast.private", "com.tron.mobile.screen-broadcast.private-cleared"] {
                SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccessGroup as String: group] as CFDictionary)
            }
        }
        forget()
        defer { forget() }
        XCTAssertFalse(beta.presentsPrivate())
        XCTAssertEqual(beta.privateClearedAt(), 0)
        try alpha.presentPrivate()
        XCTAssertTrue(beta.presentsPrivate(), "a broadcast owned by another variant sees this variant's private control")
        try beta.presentPrivate()
        try alpha.endPrivate(at: 100)
        XCTAssertTrue(alpha.presentsPrivate(), "ending one variant's marker leaves the other's in place")
        try beta.endPrivate(at: 200)
        XCTAssertFalse(alpha.presentsPrivate())
        XCTAssertEqual(alpha.privateClearedAt(), 200, "the latest clearance across variants bounds every cached frame")
        XCTAssertThrowsError(try ScreenBroadcastPassStore(accessGroup: "unentitled.\(UUID().uuidString)").presentPrivate(),
            "an app that cannot set the marker must not show private frames, even if a broadcast could still read")

        let phone = Broadcast()
        var shown = false, cleared = 0.0
        var floors: [Double] = []
        let host = ScreenBroadcastHost(
            send: { _, params in phone.sent.append(params.objectValue ?? [:]) },
            allowed: { true },
            picture: { phone.pictures += 1; return Data([0xFF, 0xD8, 0xFF]) },
            freshPicture: { after in floors.append(CMTimeGetSeconds(after)); return Data([0xFF, 0xD8, 0xFF]) },
            shown: { phone.shown += 1 },
            privateShown: { shown },
            privateClearedAt: { cleared },
            now: { phone.now }
        )
        let invoke = { (id: String) in
            DeviceInvoke(invocationId: id, capabilityId: "screen.broadcast", input: WireMap([]),
                         deadline: GatewayTimestamp.preciseString(from: phone.now.addingTimeInterval(15)))
        }
        shown = true
        await host.handle(invoke("private"))
        XCTAssertEqual(phone.sent.last?["outcome"]?.stringValue, "refused")
        XCTAssertEqual(phone.pictures + floors.count, 0, "nothing is captured while any variant presents private control")
        shown = false
        await host.handle(invoke("never-private"))
        XCTAssertEqual(phone.pictures, 1, "without any private history the latest picture is used")
        cleared = 1
        await host.handle(invoke("after-clearance"))
        XCTAssertEqual(phone.pictures, 1, "a cached picture is never used once private control has happened")
        XCTAssertEqual(floors.last, 1, "only frames presented after the clearance qualify")
        cleared = .infinity
        await host.handle(invoke("uncertain"))
        XCTAssertGreaterThan(floors.last ?? 0, 1, "an unreadable clearance requires a frame presented after the request")
        XCTAssertEqual(phone.sent.last?["outcome"]?.stringValue, "ok")
    }

    func testBroadcastRegrantAfterInterruptedWithdrawal() throws {
        let store = ScreenBroadcastPassStore(accessGroup: "MYGKXH6TY4.com.tron.mobile.testhost")
        let profile = GatewayProfile(id: UUID().uuidString, label: "Fixture", host: "localhost", port: 9847, machineId: "fixture")
        let tokens = KeychainGatewayTokenStore()
        try store.regrant()
        try tokens.save(UUID().uuidString, profileID: profile.id)
        defer {
            XCTAssertNoThrow(try store.regrant())
            XCTAssertNoThrow(try tokens.delete(profileID: profile.id))
        }

        let publisher = ScreenBroadcastPublisher(store: store)
        publisher.update(.profile(profile))
        publisher.queue.sync {}
        let original = try XCTUnwrap(store.read())
        let running = try XCTUnwrap(ScreenBroadcastGrant(store: store))
        try store.deny()
        let restarted = ScreenBroadcastPublisher(store: store)
        restarted.update(.profile(profile))
        restarted.queue.sync {}
        XCTAssertNil(try store.read(), "cold refresh removes the retained pass but cannot override off")
        XCTAssertTrue(try store.isDenied())
        XCTAssertNil(ScreenBroadcastGrant(store: store))

        try store.insert(original.pass)
        let retained = try XCTUnwrap(store.read())
        XCTAssertNil(ScreenBroadcastGrant(store: store))
        let reissued = ScreenBroadcastPublisher(store: store)
        reissued.update(.enable)
        reissued.update(.profile(profile))
        reissued.queue.sync {}
        let replacement = try XCTUnwrap(store.read())
        XCTAssertEqual(original.pass, replacement.pass)
        XCTAssertNotEqual(original.reference, replacement.reference)
        XCTAssertNotEqual(retained.reference, replacement.reference, "enable must remove even an identical retained pass")
        XCTAssertFalse(running.admit { true })
        XCTAssertTrue(try XCTUnwrap(ScreenBroadcastGrant(store: store)).admit { true })
        reissued.update(.profile(profile))
        reissued.queue.sync {}
        XCTAssertEqual(try store.read(), replacement, "ordinary reconnect keeps the current grant")

        reissued.queue.suspend()
        reissued.update(.disable)
        reissued.update(.enable)
        reissued.update(.profile(profile))
        reissued.update(.disable)
        reissued.queue.resume()
        reissued.queue.sync {}
        XCTAssertTrue(try store.isDenied(), "a superseded enable cannot clear the last off")
        XCTAssertNil(try store.read())
        XCTAssertNil(ScreenBroadcastGrant(store: store))
    }

    func testFreshBroadcastPictureIgnoresFramesFromBeforeTheRequest() async throws {
        let frames = ScreenBroadcastFrames()
        var marker: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 8, 8, kCVPixelFormatType_32BGRA, nil, &marker), kCVReturnSuccess)
        let pixel = try XCTUnwrap(marker)
        _ = try XCTUnwrap(frames.begin())
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let seconds = { (value: Double) in CMTimeAdd(now, CMTime(seconds: value, preferredTimescale: 1_000_000_000)) }
        frames.store(pixel, presentationTime: seconds(-4), deliveryTime: seconds(-4))
        let stale = await frames.snapshot(after: seconds(-3))
        XCTAssertNil(stale)
        frames.store(pixel, presentationTime: seconds(-4), deliveryTime: seconds(-2.5))
        let late = await frames.snapshot(after: seconds(-3))
        XCTAssertNil(late, "a frame presented before the request does not count even if delivered after it")
        frames.store(pixel, presentationTime: seconds(-2.9), deliveryTime: seconds(-2.8))
        let fresh = await frames.snapshot(after: seconds(-3))
        XCTAssertTrue(fresh === pixel)
        XCTAssertTrue(frames.snapshot() === pixel)
    }

    func testBroadcastRetiresFramesAndQueuedSubmissions() throws {
        let frames = ScreenBroadcastFrames()
        var marker: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 8, 8, kCVPixelFormatType_32BGRA, nil, &marker), kCVReturnSuccess)
        let pixel = try XCTUnwrap(marker)
        let first = try XCTUnwrap(frames.begin())
        frames.store(pixel, presentationTime: CMClockGetTime(CMClockGetHostTimeClock()), deliveryTime: CMClockGetTime(CMClockGetHostTimeClock()))
        XCTAssertTrue(frames.snapshot() === pixel)
        frames.end()
        frames.store(pixel, presentationTime: CMClockGetTime(CMClockGetHostTimeClock()), deliveryTime: CMClockGetTime(CMClockGetHostTimeClock()))
        XCTAssertNil(frames.snapshot())
        let second = try XCTUnwrap(frames.begin())
        XCTAssertNil(frames.snapshot())
        XCTAssertFalse(frames.admit(first) { XCTFail("retired connection sent a frame") })
        frames.store(pixel, presentationTime: CMClockGetTime(CMClockGetHostTimeClock()), deliveryTime: CMClockGetTime(CMClockGetHostTimeClock()))
        XCTAssertTrue(frames.admit(second) {})
        frames.retire()
        frames.store(pixel, presentationTime: CMClockGetTime(CMClockGetHostTimeClock()), deliveryTime: CMClockGetTime(CMClockGetHostTimeClock()))
        XCTAssertNil(frames.snapshot())
        XCTAssertNil(frames.begin())
        XCTAssertFalse(frames.admit(second) { XCTFail("retired broadcast sent a frame") })
    }

    @MainActor private final class Broadcast {
        var sent: [[String: JSONValue]] = []
        var allowed = false
        var revokeDuringPicture = false
        var pictures = 0
        var shown = 0
        var now = Date(timeIntervalSince1970: 1_000)
    }

    func testBroadcastAnswersWithTheWholeScreenOnlyWhileTheToggleIsOn() async throws {
        let phone = Broadcast()
        let host = ScreenBroadcastHost(
            send: { method, params in XCTAssertEqual(method, "device.result"); phone.sent.append(params.objectValue ?? [:]) },
            allowed: { phone.allowed },
            picture: {
                phone.pictures += 1
                if phone.revokeDuringPicture { phone.allowed = false }
                return Data([0xFF, 0xD8, 0xFF])
            },
            shown: { phone.shown += 1 },
            privateShown: { false },
            privateClearedAt: { 0 },
            now: { phone.now }
        )
        let invoke = { (id: String) in
            DeviceInvoke(invocationId: id, capabilityId: "screen.broadcast", input: WireMap([]),
                         deadline: GatewayTimestamp.preciseString(from: phone.now.addingTimeInterval(15)))
        }
        await host.handle(invoke("off"))
        XCTAssertEqual(phone.pictures, 0, "nothing is captured while Let Tron see this screen is off")
        XCTAssertEqual(phone.sent.last?["outcome"]?.stringValue, "refused")
        XCTAssertNil(phone.sent.last?["image"])

        phone.allowed = true
        await host.handle(invoke("on"))
        XCTAssertEqual(phone.sent.last?["outcome"]?.stringValue, "ok")
        XCTAssertEqual(phone.sent.last?["image"], JSONValue.object(["mimeType": .string("image/jpeg"), "data": .string("/9j/")]))
        XCTAssertEqual(phone.shown, 1, "each capture is shown on the iPhone")

        let late = invoke("late")
        phone.now = phone.now.addingTimeInterval(20)
        await host.handle(late)
        XCTAssertEqual(phone.sent.count, 2, "an invoke past its deadline is never answered")
        XCTAssertEqual(phone.pictures, 1)

        phone.revokeDuringPicture = true
        await host.handle(invoke("revoked-during-encode"))
        XCTAssertEqual(phone.pictures, 2)
        XCTAssertEqual(phone.shown, 1)
        XCTAssertEqual(phone.sent.compactMap { $0["image"] }.count, 1, "revocation must suppress the encoded picture")
    }
}
