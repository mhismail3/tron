import Foundation
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var pending: (content: UNNotificationContent, handler: (UNNotificationContent) -> Void)?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock { pending = (request.content, contentHandler) }
        let content = SealedPushAlert.content(opening: request.content, now: Date())
        lock.withLock { pending.take() }?.handler(content)
    }

    override func serviceExtensionTimeWillExpire() {
        guard let pending = lock.withLock({ pending.take() }) else { return }
        pending.handler(SealedPushAlert.fallback(pending.content, .timeout))
    }
}
