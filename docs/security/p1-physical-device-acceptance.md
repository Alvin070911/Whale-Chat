# P1 physical-device and release acceptance

This checklist separates automated regression evidence from checks that require physical devices or a production signing certificate. Passing emulator CI does not close a physical-device item.

## Automated evidence on Codex

- `AppPrefsKeyMaterialInstrumentedTest` now reports Android Keystore hardware-backed / StrongBox status in logcat. It also simulates loss of the wrapping-key alias and verifies that stale pairing identity, host key, TLS pin, and session secret are cleared before a new local identity is persisted.
- The simulated alias-loss test is not proof of OEM/TEE key invalidation behavior. It is a deterministic recovery regression.
- `WhaleClientDeletionSyncInstrumentedTest.mediaUploadAndDownloadUsePinnedHttpsAndRejectCorruptedContent` exercises the Android client against a TLS test server: HTTPS upload/download, derived Bearer token, SHA-256 verification, and cleanup of corrupt partial downloads. This is emulator automation, not a physical-device radio/network interruption test.
- Windows installer CI downloads the published v1.3.0 installer, verifies its SHA-256 against the published asset digest, installs it, upgrades in place to the current branch installer, runs a same-version repair, then uninstalls. It checks external `%APPDATA%\\WhaleChat` data preservation.
- The Windows test logs Authenticode status for both installers. If either is not signed, the workflow warns and explicitly leaves signed-release verification open; a hash-verified installer is not the same as a signed installer.

## P1-01 — Android TLS pairing and certificate pinning (physical devices)

Use at least two physical Android devices from different OEM families, with the Windows Host on the same LAN.

1. Fresh-install the current APK and pair by scanning the Host QR code.
2. Verify WSS connection and HTTPS media API access; confirm there is no cleartext LAN fallback.
3. Change the Host certificate while preserving the old phone pairing. The old phone must reject the changed certificate and remain unpaired until a new QR is scanned.
4. Scan the new QR and verify the connection succeeds with the new fingerprint.
5. Present a QR with a malformed, missing, or wrong fingerprint; pairing must fail closed.
6. Repeat with both phones paired. Verify each device pins the same expected Host certificate and one device's re-pair does not disturb the other device.

Record device model, Android version/security patch, app build SHA, Host build SHA, certificate fingerprint (public SHA-256 only), and pass/fail evidence. Never export private keys.

## P1-02 — Network changes, Doze, and recovery (physical devices)

For each OEM device:

1. Pair while connected to Wi-Fi; send messages in both directions.
2. Change Wi-Fi access point/subnet and force a DHCP address change for the Host. Verify stale WSS/HTTPS connections close and the user can reconnect using the updated Host address/QR.
3. Switch Wi-Fi to cellular and back; verify the app does not retain an invalid socket or silently downgrade to HTTP.
4. Keep the app backgrounded with screen off for at least 30 minutes; then resume and verify synchronization.
5. Keep the phone offline for at least one hour while the Host receives messages and deletions. Reconnect and verify no message resurrection, duplicate message, missing edit, or lost deletion.
6. Repeat after Android OS process death. Record OEM battery optimization / background restrictions settings and whether the OS force-stop was user initiated.

Capture timestamps, network type/subnet changes, reconnect logs, message IDs, and before/after sync state. Do not include message plaintext or API tokens in the evidence bundle.

## P1-03 — Android media transfer on physical devices

1. Upload and download an image, a video, and a generic file from each device.
2. Repeat with a slow connection and with the network deliberately interrupted during upload and download.
3. Retry after reconnect and confirm content-addressed media ID / SHA-256 matches the original file.
4. Verify a revoked device can no longer upload or download media.
5. Verify media playback works over HTTPS after the app is backgrounded and resumed.

Record file sizes, source and received SHA-256, transfer outcome, retry behavior, and device model. Use non-sensitive test fixtures.

## P1-04 — Android Keystore hardware backing and key invalidation

Run the `AppPrefsKeyMaterialInstrumentedTest` instrumentation class on each physical device. Inspect logcat entries tagged `WhaleChatKeyMaterialTest` and record:

- `keystore.hardwareBacked`
- `strongBoxBacked`
- Android API level and device model

A false hardware-backed result is not silently accepted as hardware-backed; record whether the device uses software, TEE, or StrongBox. The product's minimum acceptable security level must be decided explicitly before release.

Then test a real device key-loss / restore scenario using a dedicated test device and disposable test account. Confirm the app fails closed, clears stale pairing state, and requires a fresh QR pairing. Do not reset or clear keys on a user's primary device. The automated alias-deletion test only simulates loss and does not replace this physical test.

## P1-05 — Windows production installer upgrade and signing
See [production release signing requirements](release-signing.md). The Release workflow requires Android production keystore secrets and verifies the APK certificate against the configured Android keystore. Windows signing is enabled when both Windows PFX secrets are configured; without them the workflow builds and explicitly labels an unsigned Windows installer. A signed Windows release is still required to close P1-05; an unsigned release does not close the signed-installer acceptance item.


- CI verifies the published v1.3.0 installer SHA-256 and exercises v1.3.0 -> current branch upgrade, current-version repair, uninstall, and external user-data preservation.
- Inspect the same run's Authenticode output. A result other than `Valid` means the signed-production-installer portion remains open.
- To close the signed portion, provide/use the production code-signing certificate in the release pipeline, verify the publisher and timestamp on both the old and current installers, then repeat upgrade on a clean Windows 10/11 x64 VM using the actual signed release artifacts.
- Also verify the installed Host starts, retains DB/media/TLS identity/API token, and that uninstall follows the documented data-retention policy.

## Completion rule

P0 code-level transport and storage controls are considered complete only against a green CI run for the exact Codex commit. P1 physical items above remain open until their recorded real-device or signed-release evidence exists. PR #7 remains open and must be merged manually by the repository owner.
