# LAN Transport Security Audit and Migration Plan

Status: audit only. This document does not claim that LAN transport is encrypted or that the remediation is complete.

## Verified current exposure on Codex

- Host WebSocket listener is created with `node:http` in `apps/host-node/src/host.ts` and binds to `0.0.0.0`.
- Media listener is created with `node:http` in `apps/host-node/src/media-server.ts` and binds to `0.0.0.0`.
- Android uses `ws://` for the host socket and `http://` for media requests in `WhaleClient.kt`.
- Android's shared OkHttp client currently has no certificate pinning configuration.
- Android manifest still enables cleartext traffic. It must remain unchanged until every required LAN request is migrated and verified.
- QR pairing currently carries host, port, short-lived token, host public key and display name; it has no TLS certificate fingerprint.
- Existing X25519/SecureChannel application-layer encryption and host public-key verification must remain enabled. TLS is an additional transport layer, not a replacement.
- Electron's loopback-only local API on port 47802 is a separate boundary and is not part of the LAN TLS migration.

## Android LAN request inventory

The following operations currently use the media listener over cleartext HTTP:

- stickers list, create, send and delete;
- custom decoration delete and bundled decoration asset retrieval;
- persona read/write and persona quiz/template operations;
- translation list, translation request and DeepSeek connection test;
- media upload and media download;
- decoration state URLs returned to the UI.

The WebSocket handshake currently uses cleartext WS. All URL construction must be centralized so new routes cannot accidentally retain an HTTP URL.

## Required implementation design

1. Generate a self-signed X.509 server certificate and private key on first host startup using a maintained, cross-platform Node dependency. Persist them under the host data directory; create files with owner-only permissions where supported. Never log or expose the private key.
2. Compute the SHA-256 fingerprint over the certificate DER bytes. Include the fingerprint in the pairing QR payload and in both TypeScript and Kotlin parsers. Validate exact format and reject duplicate or malformed values.
3. On Android first pairing, require the QR fingerprint and persist it with the pairing material. On every WSS and HTTPS connection, validate certificate validity dates and exact SHA-256 fingerprint equality. A custom trust manager must trust only that pinned certificate; it must not trust arbitrary certificates. Any hostname-verification relaxation is acceptable only when the exact QR-pinned certificate is independently validated on every TLS handshake.
4. Use the same host certificate for WSS and HTTPS. Centralize URL scheme selection in one helper and migrate every media endpoint and bundled asset URL.
5. Clear the stored TLS fingerprint whenever pairing material is cleared. Missing fingerprints on legacy pairings must fail closed and require a fresh QR pairing; do not silently downgrade to HTTP.
6. Define certificate loss/rotation behavior explicitly. A replacement certificate must not be silently trusted; require a fresh QR scan or a separately authenticated rotation protocol.
7. Only after all LAN calls and tests use TLS, disable Android cleartext traffic and add a regression test that rejects accidental cleartext URLs.
8. Preserve the existing SecureChannel protocol and all E2E authentication/replay protections.

## Required regression coverage

- Host certificate creation, persistence across restart, private-key file permissions, malformed/corrupt certificate recovery, and concurrent first-start behavior.
- WSS and HTTPS both present the same expected certificate and reject a different certificate.
- Android QR parsing: valid fingerprint, missing fingerprint, malformed fingerprint, duplicate fingerprint and legacy QR behavior.
- Android pin validation: correct pin succeeds; wrong pin, expired certificate, not-yet-valid certificate and changed certificate fail closed.
- All media endpoints, uploads, downloads and bundled decoration assets use HTTPS.
- Reconnection after process death, host restart, IP address change, multiple paired devices, certificate loss and explicit re-pairing.
- Existing Host, media, Android unit, emulator and release-build suites remain enabled and pass.

## Acceptance gate

Do not mark transport security complete, disable cleartext globally, or invite manual merge until the implementation is committed to Codex and the CI run for that exact commit passes Node/Host tests, Android unit tests, Android emulator instrumentation, and required build jobs. A green run for an earlier commit is not evidence for this migration.
