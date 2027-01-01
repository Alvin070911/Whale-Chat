# Android key-material and media-transport review

Review target: PR #7, branch `Codex`. This document records source-backed findings, implemented controls, current CI evidence, and release blockers. An implementation is not called verified until its corresponding test has passed.

## Confirmed finding: P0 media HTTP is unencrypted on the LAN

- `apps/host-node/src/media-server.ts` uses plain `node:http` and binds to `0.0.0.0`.
- Android builds media API and playback URLs using `http://<host>:<mediaPort>/...`.
- The Android main manifest allows cleartext traffic.
- Media APIs accept per-device Bearer credentials; video playback can also pass the same long-lived media token in a URL query parameter.

Impact: a same-network attacker able to observe or modify traffic can capture/replay media credentials and read or tamper with media responses. WebSocket message-frame encryption does not protect this separate HTTP channel.

### Existing compensating controls (not a TLS substitute)

- Media tokens are derived using a distinct HKDF info value from the long-lived WebSocket/session secret.
- Query-token authorization is limited to GET requests for a single content-addressed `/media/:sha256` resource.
- Duplicate `token` parameters and any extra query parameter alongside a query token are rejected; normal header-authenticated upload metadata (`name`/`mime`) remains supported.
- Query tokens cannot authorize uploads, sticker endpoints, or other state-changing/control endpoints.
- Device unpairing immediately revokes both Bearer and query media credentials.
- Media content type, media ID, filename, response headers, and cache policy are hardened.

Regression coverage: `apps/host-node/test/host.test.ts`, `media-server.test.ts`, and `v14-api.test.ts`.

These controls reduce credential scope and post-revocation exposure, but **do not protect credentials or media in transit**.

### Required remediation before release

1. Implement host certificate provisioning, secure persistence, expiry, rotation, and recovery.
2. Transfer a certificate/public-key fingerprint through an authenticated pairing flow; pin/verify it on Android and desktop clients.
3. Move every media API and media playback path to TLS and reject HTTP downgrade.
4. Replace long-lived query credentials with short-lived media-ID/method-bound playback grants with expiry and replay protection, or use player support for Authorization headers.
5. Test valid trust, wrong certificate, expiry, rotation, downgrade rejection, authorization, and revocation.
6. Only after client/server migration is complete, remove broad Android cleartext allowance.

Do not change only the URL scheme to HTTPS. The server, trust bootstrap, certificate lifecycle, and both clients must be migrated together.

## Android Keystore key-material remediation

Previously, the X25519 identity private key and paired 64-byte master/session secret were stored as plaintext SharedPreferences values.

The current Codex implementation:
- encrypts identity and session material with AES-256-GCM;
- keeps the wrapping key in Android Keystore, not SharedPreferences;
- uses distinct AAD labels and randomized GCM IVs;
- migrates legacy plaintext values and removes them after encrypted persistence;
- clears pairing material if ciphertext authentication or Keystore key recovery fails;
- preserves the device identity when pairing is explicitly cleared, while deleting the session secret.

Regression coverage:
- `AppPrefsKeyMaterialInstrumentedTest`: ciphertext-only persistence, reopen/decrypt, legacy migration, and clear-pairing behavior.
- `AppPrefsRecoveryTest`: corrupt session value recovery, invalid identity regeneration, and durable pairing cleanup.

Limitations:
- biometric/device-credential authentication is not required;
- hardware-backed status is not asserted;
- rooted/compromised devices and in-memory extraction while the process is active are outside this at-rest control.

## Latest CI evidence (2026-12-31)

- Latest code revision covered by the complete CI run: `a5e9187cd2520f28a38fb7e2f41e4ce359b2f5444217112ce4036186a061d5df`; subsequent commits only updated audit documentation.
- [Actions run 52977508180](https://github.com/Alvin070911/Whale-Chat/actions/runs/52977508180): both `verify` and `android` jobs completed successfully.
- Verify includes npm ci, protocol/Host builds, workspace tests, DSH plugin tests, desktop UI build, CSS checks, and npm audit; audit reported `found 0 vulnerabilities`.
- Android unit tests/build and emulator instrumentation completed successfully; diagnostics artifact was uploaded.
- This is Android Emulator evidence only, not a physical-device/OEM/Doze/network-switch certification.

## Remaining release blockers

| Area | State |
| --- | --- |
| Android Keystore wrapping | Implemented; current Android CI passed |
| Media HTTP TLS and client pinning | Not implemented; P0 release blocker |
| Long-lived query media token | Restricted to read-only single-media GET, but still present; replace before release |
| Physical Android network/Doze/OEM behavior | Not verified; requires real devices |
| PR merge | PR #7 remains open; no automatic merge |

PR #7 remains open. All code changes must stay on `Codex`; do not modify `main` or auto-merge.


## 状态校正（2027-01-01）

本文最初记录的“媒体 HTTP 明文传输”是历史发现，不代表当前 Codex 状态。当前实现已将 LAN WebSocket 和媒体服务迁移至 WSS/HTTPS，配对时分发证书 SHA-256 指纹，客户端固定验证证书，Android cleartext 已关闭。桌面 Local API 仍是仅监听 127.0.0.1 的独立本机接口。

Android Keystore 当前仍未强制生物识别/设备凭据认证，也未对所有 OEM 设备证明硬件-backed 状态。该项需要真实设备实测并明确产品策略，不能仅凭 Emulator 关闭。

未完成验收仍包括真机网络切换/Doze、最终签名 Windows 安装包、异机全量备份恢复、诊断/崩溃/导出脱敏、媒体磁盘压力和删除账本安全压缩。
