# Tron privacy policy

Tron is a personal agent that runs on your own Mac. The iPhone app connects only to your Mac.

## What stays on your devices
Your chats, files, settings and AI provider credentials are stored on your Mac. The iPhone keeps a cache of recent chats and its pairing key in the iOS Keychain. The developer has no server that receives your conversations.

## AI providers
When you chat, your Mac sends your messages directly to the AI provider you signed in to (for example Anthropic or OpenAI), under that provider's own terms and privacy policy.

## Notifications
To wake your iPhone, your Mac sends notifications through a small relay run by the developer on Cloudflare, which forwards them to Apple's push service.
- By default, a notification carries only generic text such as "Tron has an update. Open Tron to view it." or "Tron needs your input. Open Tron to respond."
- If you turn on Settings › Notifications › Show previews, the notification text includes a short preview of your agent's message. The relay then sees that text while forwarding it. It does not store the text; it keeps a record of each request (an ID and a hash, not the text) for up to 7 days to prevent duplicates.
- The relay stores your iPhone's push token while notifications are active, and deletes it 30 days after it is disabled, for example when Apple reports the token invalid.
- The relay's code logs no message text, push tokens or identifiers. Cloudflare, which runs the relay, sees your Mac's network address.

## Analytics and tracking
Tron has no analytics, advertising or tracking, and collects no data for the developer. TestFlight shares crash reports and feedback you choose to send with the developer, under Apple's TestFlight terms.

## Contact
Open an issue on this project's GitHub repository, or use TestFlight's Send Beta Feedback.
