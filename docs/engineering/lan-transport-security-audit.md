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


## P1/P2/P3 hardening follow-up (2027-01-01)

### P1 — local API media exposure and packaged Host

- The Electron local API remains bound exclusively to `127.0.0.1`. All state/data routes continue to require `x-whale-token`; only GET/HEAD content-addressed media and bundled decoration assets remain public so renderer `<img>` elements can load without custom headers.
- Local `/media/{id}` accepts only lowercase SHA-256 identifiers and requires a matching media record/file. It retains signature-derived MIME, `nosniff`, sandbox CSP, private/no-store caching and inline display only for verified raster images.
- Removed wildcard `Access-Control-Allow-Origin: *` from local `/media/{id}` responses. Normal image display does not require CORS, while arbitrary web origins can no longer script-read media responses through wildcard CORS. The media ID is a content address, not an authorization credential; local machine access remains a deliberate renderer compatibility boundary.
- Regression coverage now checks that an image URL remains usable without an API token, an attacker Origin receives no wildcard CORS permission, malformed IDs return 404, and ordinary API data still requires the token.
- Added a Windows CI smoke test against the actual bundled `resources/host.mjs`: first startup, WSS and HTTPS listeners, loopback API authentication, API token rotation, certificate fingerprint persistence across restart, refusal of a partial TLS identity, and explicit certificate rotation producing a new fingerprint.
- Still requires owner-side acceptance on the final Windows installer/package, because CI exercises the bundled Host runtime but does not validate every installed Electron packaging/signing/upgrade path.
- Still requires a physical Android phone on the target Wi-Fi network for QR pairing, WSS reconnect, upload/download, decoration assets, host IP change, Wi-Fi roaming, wrong-certificate rejection and long-offline recovery. Emulator CI is not a substitute for this device/network acceptance.

### P2 — media and HTTP resource controls

- Media uploads remain capped at 200 MiB. An oversized declared Content-Length is rejected before buffering begins; actual streamed bytes remain independently bounded by `readBody`.
- At most one media upload is buffered at a time. Additional upload attempts receive HTTP 503 with `Retry-After: 2`; rejected bodies are drained without application-level buffering.
- The media HTTPS listener now bounds headers to 15 seconds, request-body reception to 120 seconds, keep-alive to 5 seconds and accepted sockets to 32.
- The loopback API bounds headers to 15 seconds, request-body reception to 120 seconds, keep-alive to 5 seconds and accepted sockets to 64. SSE response streams remain open; requestTimeout governs request-body reception rather than the lifetime of the response stream.
- Content-addressed media files are written to unique same-directory temporary files and renamed to their final SHA-256 name only after the complete write succeeds. A failed write therefore cannot publish a partially written file under the final content ID.
- Existing 128 KiB limits on media control JSON routes, response-close stream cancellation, request-abort handling, socket cleanup on shutdown and bounded link-preview fetch deadlines remain enabled.
- Added regression coverage for early Content-Length rejection and concurrent upload back-pressure. Aggregate media-disk quota and long-duration physical-device throughput/DoS testing remain operational acceptance items; no destructive automatic media eviction or arbitrary lifetime TTL has been introduced.

### P3 — credential lifecycle and recovery

- Added authenticated `POST /security/api-token/rotate`. It writes a new 192-bit random token to a same-directory temporary file, atomically replaces the persisted token file, updates the in-memory token, and returns the new token only to the caller authenticated with the previous token. The previous token is invalid immediately; token values are not logged.
- Added regression coverage for unauthenticated rotation rejection, new-token format/persistence, old-token rejection and new-token acceptance.
- DeepSeek API credentials remain in a separate private file, are not included in settings snapshots or health responses, and are represented in UI state only by a last-four-character hint. Existing tests cover restart persistence, replacement and explicit clearing.
- TLS identity remains persistent and pinned. Missing one half of the certificate/key pair, invalid/expired identity or mismatched key/certificate fails closed; rotation requires deleting both files and re-pairing all Android devices. The documented backup/restore procedure must preserve both TLS files together with the data directory if device pairings are to remain valid.
- POSIX private-key/API-token permissions and Windows data-tree ACL enforcement remain active. Windows packaged smoke now verifies TLS persistence, partial-loss refusal, explicit rotation and API-token revocation.
- Remaining P3 acceptance: exercise backup/restore on a clean second host, verify all devices remain paired only when the original TLS identity is restored, verify all devices fail closed and re-pair after explicit certificate rotation, and inspect real support/diagnostic bundles for accidental secret disclosure.

### Current acceptance boundary

- Cloud-side implementation and regression coverage above are committed only to `Codex`; the exact latest commit must pass the full CI matrix before code acceptance.
- CI cannot prove physical Android Wi-Fi behavior or the final end-user Windows installer upgrade path. Those remain explicit manual device/package acceptance gates; they must not be reported as passed based on emulator or bundle-only tests.
- PR #7 remains open and unmerged. No changes are made to `main`.


## 状态校正与第二轮剩余验收（2027-01-01，Codex 当前实现复核）

本节优先于本文早期迁移计划中的旧状态描述。早期段落记录的是迁移前风险，不应再当作当前代码状态。

### 已实现的传输控制

- Host WebSocket 使用 HTTPS-backed WSS；媒体服务使用 HTTPS；两者共享持久化 TLS 身份，最低 TLS 1.2。
- 配对数据携带证书 SHA-256 指纹；Android 与桌面端 LAN 客户端验证固定证书；Android cleartext traffic 已关闭。
- Windows 数据目录 ACL、Host TLS 身份持久化、Token 轮换、媒体单并发上传、单文件 200 MiB 上限、请求超时、连接数限制和原子文件发布已在 Codex 实现。
- 桌面本地 API 仅绑定 127.0.0.1；它是本机边界，不应与 LAN 媒体 TLS 混为一谈。

### 本轮新增

- 媒体目录总容量配额：默认 10 GiB，可通过 WHALE_MEDIA_MAX_BYTES 配置；写入队列串行化，配额检查覆盖孤儿文件和临时文件；超额返回 HTTP 507。重复内容寻址上传不重复占用磁盘。
- Android Gradle 验证对临时依赖下载失败最多重试 3 次；最终失败仍使 Job 失败，不跳过测试。

### 仍未验收的发布门槛

1. Android 真机配对、证书拒绝、Doze、Wi-Fi/蜂窝切换和长时间断线恢复；CI Emulator 不能代替。
2. 最终签名 Windows 安装包的安装、升级、卸载、重启和数据保留/迁移测试。
3. 第二台实体主机的完整备份/恢复演练，必须验证 DB、WAL 状态、媒体目录、TLS 身份、API Token 与设备重新配对语义。
4. 诊断包、崩溃报告、日志与用户导出数据的端到端密钥脱敏审查。
5. 媒体配额在磁盘空间不足、并发写入、进程崩溃和清理任务交错时的压力测试。
6. 删除账本压缩协议尚未实现；在设备同步屏障设计完成前不得按时间清理永久删除 ID。

### 验收纪律

代码存在不等于验收通过。每个项目只有在对应测试/实机证据附于当前提交后才可关闭。PR #7 保持 Open；所有改动仅提交到 Codex；不修改 main、不自动合并。


## 本轮后续补充：完整备份、媒体写入和资源压力验证

- 媒体写入统一改为共享 MediaStorage：HTTP 上传、HostService 内部保存和链接预览共用同一串行配额队列、临时文件原子发布和默认 10 GiB 总容量限制。新增直接调用 HostService 的回归测试，防止内部写入绕过总配额。
- 媒体压力测试扩展为一个慢速上传占用上传槽位时，同时发起 12 个竞争上传；每个竞争请求都必须得到带 Retry-After 的 503，活动上传槽位保持为 1。
- 本地 API SSE 压力测试同时维持 24 条 UI 流和 12 条插件流，验证活动状态、部分断连、全部断连后的清理，以及服务器在压力后可重新接受连接。
- 完整数据目录恢复测试从已停止的源 Host 复制整个数据目录到空白目标目录，验证 DB、删除账本、设备配对记录、媒体元数据/文件、API Token、主机公钥和 TLS 指纹。再主动轮换 TLS 文件，验证指纹改变而业务数据仍保留。
- 完整备份与恢复操作要求在 Host 停止后复制**整个数据目录**。自动生成的 backups/*.db 仍然只是 SQLite 数据库快照，不包含媒体目录、设备身份、TLS 私钥和 API 凭据；不要把单个 .db 文件误称为完整主机备份。
- Android CI 的模拟器脚本当前包含独立进程 Process.killProcess/START_STICKY 恢复，以及在 instrumentation 之外执行 adb shell am force-stop、确认进程退出、重新启动 Activity 并校验 SQLite 状态。这些覆盖了云端模拟器的 OS 级终止/重启；不同厂商的物理手机、Doze、省电策略和网络切换仍未由模拟器代替。

### 当前未能由代码提交单独关闭的外部验收

1. 不同厂商真实 Android 手机的配对、错误证书拒绝、Doze、Wi-Fi/蜂窝切换和长期离线恢复。
2. 第二台实体主机、不同磁盘/文件系统上的完整目录恢复演练。
3. 最终签名 Windows 安装包的覆盖升级、卸载、重装和数据迁移验收。
4. 真实网络环境中的长时上传、SSE、并发连接和磁盘空间耗尽 soak。
5. 永久删除 ID ledger 压缩仍然禁用；在长期离线设备与全量历史屏障得到实际验证前，不按 TTL 删除永久 ID。
