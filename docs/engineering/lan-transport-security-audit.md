# LAN Transport Security Audit and Migration Plan

Status: implementation in progress. The following TLS migration changes are prepared for the Codex branch; do not treat the work as accepted until the exact commit's CI passes.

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

## Implementation submitted for CI validation

- Added persistent host TLS identity generation using a P-256 / SHA-256 self-signed X.509 certificate. The host stores its private key as an owner-only file on POSIX systems, validates the certificate/key pair on startup, and refuses partial or expired identities instead of silently rotating them.
- Migrated the host WebSocket listener to HTTPS-backed WSS and the media listener to HTTPS with the same certificate.
- Extended the Node, legacy Dart, and Android pairing payloads with a mandatory 64-character lowercase SHA-256 certificate fingerprint (`f`). Missing, malformed, or duplicate fingerprints are rejected; older QR codes require scanning a newly generated code.
- Android persists the fingerprint with pairing credentials. Its OkHttp WebSocket and HTTP client validates certificate validity, self-signature, server-auth extended key usage, digital-signature key usage, and exact DER SHA-256 fingerprint on every TLS connection.
- All LAN media URLs built by Android's WhaleClient now use HTTPS, the socket uses WSS, and Android cleartext traffic is disabled. The loopback-only desktop local API remains separate and unchanged.
- Added tests for certificate persistence, concurrent identity generation, incomplete identity refusal, host WSS/HTTPS certificate consistency, QR fingerprint parsing, Android fingerprint rejection and pairing cleanup.

## Outstanding acceptance checks

- Run Node/Host and Android unit/emulator/build suites on the exact commit. No result from a previous commit may be used as acceptance evidence.
- Inspect CI diagnostics and fix every failure without removing or weakening tests.
- Verify the Windows packaged Host startup and certificate persistence path, including restart and explicit re-pair after certificate loss/expiry.
- Keep PR #7 open and unmerged; merge remains a manual owner action.


## Implementation now present on Codex

- Host TLS identity generation and persistence use the `selfsigned` runtime dependency. The host validates certificate dates, self-signature, CA status and key-pair matching; it refuses incomplete identity files instead of silently rotating them. On POSIX, the private-key file is repaired/enforced to mode 0600 and symlink identity files are rejected.
- The WebSocket listener is HTTPS-backed (WSS) and the media listener is HTTPS-backed. Both consume the same persisted certificate and require TLS 1.2 or newer.
- QR pairing now carries the SHA-256 digest of the exact certificate DER. TypeScript and Kotlin reject legacy QR payloads that omit the pin.
- Android stores the pin with the pairing material and clears it when unpairing. Its OkHttp client uses a dedicated trust manager that checks certificate validity, self-signature, non-CA status, server-auth EKU, digital-signature key usage and exact certificate fingerprint. The hostname verifier repeats the exact pinned-certificate check because the host's LAN IPv4 address may change while its persisted certificate identity remains the same.
- The application-wide Coil image loader now shares the same pinned OkHttp client as WhaleClient, so images, avatars, dynamic-feed photos and decoration assets do not fall back to an unpinned default client. The trust manager delegates non-pinned public HTTPS certificates to Android's platform CA trust, and the default hostname verifier remains active for those external hosts. When the QR pin or pairing state changes, the image loader is replaced together with the network client.
- Android media URLs are centralized through an HTTPS base URL; the WebSocket uses WSS. Android manifest cleartext traffic is disabled. The Electron local API remains a separate loopback-only HTTP service and is intentionally not migrated to LAN TLS.
- Existing SecureChannel / E2E authentication and replay protection remain in place as an application-layer security boundary in addition to TLS.

## QR parser hardening and added regression coverage

- Pairing QR parsing must accept only the exact `whale://pair` authority, with no user-info, port, path or fragment.
- The advertised host is currently an IPv4 LAN address. Both protocol implementations reject non-canonical IPv4 values, malformed octets and duplicate identity parameters rather than silently selecting one value.
- Host tests verify WSS and HTTPS expose the same pinned certificate, wrong pins fail, and cleartext HTTP cannot reach either LAN listener.
- Certificate identity tests cover persistence, same-process concurrent first startup, incomplete identity pairs, private-key permissions, mismatched key/certificate pairs, expired host certificates and symlink rejection on POSIX.
- Android pinning tests cover exact-pin acceptance, wrong/malformed pins, expired certificates, single-leaf-only server chains and rejection of client-certificate trust.

## Explicit certificate rotation procedure

There is intentionally no silent certificate replacement. To rotate a host certificate:

1. Stop WhaleChat Host completely.
2. Back up the application data directory using the normal database/data backup procedure.
3. Delete **both** `host-tls.key.pem` and `host-tls.cert.pem` from the host data directory. Do not delete only one file; an incomplete pair is designed to fail startup closed.
4. Start Host again so a new certificate and fingerprint are generated.
5. Re-pair every Android device by scanning the newly displayed QR code. Existing devices must fail closed until re-paired because their stored fingerprint identifies the previous certificate.

On Windows, `resolvePaths()` now secures the complete data tree before Host credentials or TLS identity are written. It disables inherited ACLs and replaces access rules on the root and every existing descendant with explicit Full Control grants only for the current user, LocalSystem and local Administrators. Reparse points inside the data tree and ACL-enforcement failures cause startup to fail closed. This applies equally to the default AppData location and custom `WHALE_DATA_DIR` paths.

## Remaining acceptance gates

- The commit under test must pass the Node/Host, protocol, Android unit, Android emulator instrumentation, desktop/UI and dependency-audit jobs. A successful job from an earlier SHA is not a substitute.
- CI includes a Windows Host job to run TLS identity and WSS/HTTPS-focused tests and bundle the Host runtime. Its ACL regression now starts from a deliberately over-permissive custom data directory, then verifies that the root, a pre-existing nested file and the generated TLS private key have protected DACLs containing exactly the current user, LocalSystem and local Administrators. The complete Host suite remains on the Linux verify job because unrelated SQLite temp-file cleanup EBUSY failures occur in existing Windows test fixtures.
- Run a packaged Windows host smoke test covering first certificate creation, restart persistence, concurrent start prevention, certificate-file loss, listener binding and explicit re-pair after rotation.
- Run a physical Android device smoke test covering QR pairing, WSS reconnect, media upload/download, decoration assets, IP change and wrong-certificate rejection. Emulator/unit coverage is useful but does not replace testing on an actual Android device and target Wi-Fi stack.
- P0 Windows custom-data-directory ACL enforcement and regression coverage are implemented; acceptance depends on the exact Codex commit passing the Windows CI job.
