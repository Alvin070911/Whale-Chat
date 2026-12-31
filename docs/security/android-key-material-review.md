# Android key-material and media-transport review

Review target: PR #7, branch `Codex`. This document records source-backed findings and the remediation added in the current review. CI evidence is linked to the exact commit/run; anything still running is not treated as passed.

## Confirmed findings

### P0 — Media HTTP is exposed on the LAN without transport encryption

- `apps/host-node/src/media-server.ts` creates a plain `node:http` server and binds it to `0.0.0.0`.
- `HostService` starts the media listener on the configured media port (normally the host port + 1); Android constructs `http://<host>:<mediaPort>/...` URLs.
- Android's main manifest explicitly sets `android:usesCleartextTraffic="true"`.
- The media API accepts a long-lived per-device Bearer credential. The video playback path also supports the same credential in a URL query parameter.

Impact: an attacker able to observe or modify traffic on the same network can capture/replay media credentials and read or tamper with media responses. E2E encryption of WebSocket message frames does not protect this separate HTTP channel.

Required remediation before release:
1. Introduce authenticated TLS for the media listener and define certificate provisioning, rotation, expiry, and recovery.
2. Pin/trust the host certificate or public key on Android and desktop; reject hostname/certificate mismatch and downgrade to HTTP.
3. Remove long-lived credentials from URL query strings. If media playback cannot send headers, use short-lived, media-ID/path-bound signed URLs with strict expiry and replay limits.
4. Add integration tests for valid trust, wrong certificate, expired/rotated certificate, HTTP downgrade rejection, and unauthorized media access.
5. Only then remove broad cleartext allowance and add an explicit development-only exception if needed.

Do not change only the URL scheme to HTTPS: the server, certificate lifecycle, and both client trust implementations must ship together.

### P1 — Android long-term identity and session key were plaintext in SharedPreferences

Source review found that `AppPrefs` previously wrote the X25519 private identity and 64-byte paired master/session key directly to the `whalechat` SharedPreferences file. `allowBackup="false"` reduces backup exposure but does not encrypt these values at rest.

### Remediation committed to Codex

- `AppPrefs` now encrypts the `identity` and `masterKey` values with AES-256-GCM.
- The wrapping key is generated and retained by Android Keystore; it is not stored in SharedPreferences.
- Each value uses a distinct AAD label (`whalechat/prefs/<name>/v1`) and a fresh randomized GCM IV.
- Existing installations migrate legacy plaintext values on first read and remove the plaintext entry only after the encrypted value is durably committed.
- If ciphertext cannot be authenticated or the Keystore key is unavailable/invalidated, pairing material is cleared and the device identity is regenerated rather than silently retaining an unusable old pairing.
- Clearing pairing removes the encrypted session key while preserving the device identity.

Regression coverage added in `AppPrefsKeyMaterialInstrumentedTest`:
- ciphertext-only persistence and reopen/decrypt stability;
- migration of legacy plaintext identity and session key;
- pairing clear removes the encrypted session key but retains the device identity.

Limitations: this uses Android Keystore but does not yet require biometric/device-credential authentication, and the code does not assert that the generated key is hardware-backed. Device compromise/root access and memory extraction while the app is running remain outside this at-rest control. CI instrumentation must pass before this remediation is marked verified.

## Current release blockers not closed by this change

| Area | State |
| --- | --- |
| Android Keystore wrapping for identity/session key | Implemented on Codex; instrumentation/CI pending |
| Media HTTP TLS and certificate pinning | Not implemented; P0 release blocker |
| Long-lived query-string media credential | Still supported; replace with short-lived path-bound authorization |
| npm audit | Latest verified audit reported 6 findings: 3 Critical and 3 Moderate, including `tinypool`, `@vitest/mocker`, `vite`, and `esbuild`; toolchain upgrade still pending |
| Real-device network/Doze/OEM behavior | Not verified by emulator-only CI |
| PR merge | PR #7 remains open; no automatic merge |

## Evidence

- Dependency remediation was subsequently completed and verified on an earlier Codex commit: [Actions run 52975042288](https://github.com/Alvin070911/Whale-Chat/actions/runs/52975042288) completed both `verify` and `android` successfully; the audit step explicitly reported `found 0 vulnerabilities`. This supersedes the older six-finding result in run 52973909492 for that earlier dependency tree.
- The Keystore implementation and its new instrumentation tests were committed after run 52975042288. Runs for the newer commits were cancelled by later pushes; the latest Codex head must complete a fresh Android CI run before this change is marked verified.
- The zero-vulnerability result is evidence for the dependency-lock state tested by run 52975042288, not a substitute for re-running CI on the current head.
