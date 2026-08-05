# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] — 2026-08-04

### Added

- **Typing simulation** — outbound messages can emit WhatsApp's `composing`
  ("typing…") presence for a content-proportional duration before delivering,
  instead of appearing instantly. Off by default (`TYPING_SIMULATION_ENABLED=false`);
  when off, behaviour and timing are unchanged.
  - Duration derived from words-per-minute, with jitter, sentence-boundary pauses,
    and reduced cost for URLs and emoji.
  - `TYPING_MAX_MS` is a **total** per-send budget, not a per-chunk clamp, so a
    chunked message can never block a request for minutes.
  - Optional chunking splits long text into several bubbles on sentence or word
    boundaries, never breaking a word or a URL.
  - Per-chat serialization so concurrent sends cannot interleave their typing
    indicators; parallel across different chats, with a bounded queue.
  - Config resolves **request > session > env**, clamped at every layer.
- **Delivery tracking** — `GET /messages` refreshes message status from WhatsApp's
  own acks (`sent` → `delivered` → `read`). Status only ever moves forward.
- Two plugin hook events: `message:typing:start` and `message:typing:stop`.
- Optional presence primitives on the engine interface: `supportsPresence`,
  `startTyping`, `stopTyping`, `markSeen`, `getMessageAcks`.

### Fixed

- **A device unlinked from the phone no longer crashes the API.** whatsapp-web.js
  attaches an async `framenavigated` handler that nothing awaits; on LOGOUT the
  subsequent reconnect destroyed the browser and the pending `inject()` rejected
  with `Execution context was destroyed`, terminating the process. Unhandled
  rejections are now logged and survived; `LOGOUT` and `Authentication failed` no
  longer schedule futile reconnects.
- **Typing presence never actually reached recipients.** `Client.getChatById()`
  throws `DataError: IDBObjectStore` on current WhatsApp Web builds, and
  `Chat.sendStateTyping()` returns `true` unconditionally without awaiting its
  async helper — so the failure was invisible. Presence now goes through
  `pupPage.evaluate` with `await`, using the raw chat ID.
- **Sends to LID-addressed chats reported failure despite delivering.**
  `Client.sendMessage()` resolves `undefined` for `…@lid` contacts; the real
  message ID is now recovered from WhatsApp's message store.
- Session restore retries once before the settle watchdog fails it — a stalled
  restore usually succeeds on the second attempt, and failing outright costs a
  physical QR re-scan.
- `LocalWebCache.persist()` no longer crashes the process at session start
  (`webVersionCache: { type: 'none' }`).
- Docker: `TYPING_*`, `SESSION_SETTLE_TIMEOUT_MS`, `BASE_URL`, `QR_TOKEN_*`,
  `CORS_ORIGINS` and the rate-limit variables now pass through `docker-compose.yml`.
  Previously setting `TYPING_SIMULATION_ENABLED=true` had no effect in Docker.

### Security

- `npm audit` reports **zero vulnerabilities at every severity** (was 21, including
  one critical). Resolved via three transitive `overrides` — `tar`,
  `@tootallnate/once`, and a swagger-scoped `js-yaml` — rather than a major
  `sqlite3` bump that would leave TypeORM's declared peer range. See
  [Dependency overrides](README.md#dependency-overrides).

### Changed

- `whatsapp-web.js` is **pinned to exactly `1.34.7`**. The workarounds above are
  calibrated to that release; widening the range can silently reintroduce every
  failure listed here. See [WhatsApp Web compatibility](README.md#whatsapp-web-compatibility).
- Restored the original MIT copyright notice alongside the current one, as
  required for a derivative work.

## [0.0.2] — 2026-08-02

### Added

- QR token security: browser scan links are HMAC-signed and short-lived.
- Readiness probe (`/api/health/ready`) pinging both databases.
- Session settle watchdog (`SESSION_SETTLE_TIMEOUT_MS`) to free a hung Chromium.

### Fixed

- `sessions/stats/overview` route no longer shadowed by the `:id` parameter route.

## [0.0.1]

- Initial tagged build of this fork, derived from
  [OpenWA](https://github.com/rmyndharis) by Yudhi Armyndharis.

[1.1.0]: https://github.com/3bsalam-1/OpenWA-mini/releases/tag/v1.1.0
[0.0.2]: https://github.com/3bsalam-1/OpenWA-mini/releases/tag/v0.0.2
[0.0.1]: https://github.com/3bsalam-1/OpenWA-mini/releases/tag/v0.0.1
