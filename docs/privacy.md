# Tron privacy policy

Tron is a personal agent that runs on your own Mac. The iPhone app connects only to your Mac.

## What stays on your devices
Your chats, files, settings and AI provider credentials are stored on your Mac. The iPhone keeps a cache of recent chats and its pairing key in the iOS Keychain. The developer has no server that receives your conversations.

## AI providers
When you chat, your Mac sends your messages directly to the AI provider you signed in to (for example Anthropic or OpenAI), under that provider's own terms and privacy policy.

## Notifications
To wake your iPhone, your Mac sends notifications through a small relay run by the developer on Cloudflare, which forwards them to Apple's push service.
- Notification content is end-to-end encrypted. Your Mac encrypts each alert's title and text with a key only your iPhone holds, and your iPhone decrypts it before showing it. The relay and Apple see only delivery details, never the content: which iPhone an alert is for, a request ID, its kind and urgency, a key ID and when it expires.
- If your iPhone cannot decrypt an alert, for example after a restart before you first unlock it, it shows the generic text the relay sends with every alert, such as "Input needed" or "Tron has an update. Open Tron to view it."
- With Settings › Notifications › Show previews off, alerts carry generic text instead of your agent's message.
- The relay keeps a record of each request (IDs, a hash and the delivery result, not the content) for up to 7 days to prevent duplicates.
- The relay stores your iPhone's push token, and deletes it 180 days after its last use or 30 days after Apple reports it invalid.
- The relay's code logs no push tokens or identifiers. Cloudflare, which runs the relay, sees your Mac's network address.

## Analytics and tracking
Tron has no analytics, advertising or tracking, and collects no data for the developer. TestFlight shares crash reports and feedback you choose to send with the developer, under Apple's TestFlight terms.

## Contact
Open an issue on this project's GitHub repository, or use TestFlight's Send Beta Feedback.
