# Production release signing

The production Release workflow enforces Android production signing and supports two Windows signing modes. Signed Windows releases are preferred; when no Windows signing material is configured, the workflow can still build and publish an **unsigned** Windows installer as long as it is explicitly labeled.

## Required GitHub Actions secrets

Configure these in the repository's Actions secrets:

| Secret | Required | Contents |
| --- | --- | --- |
| `WINDOWS_SIGNING_CERT_BASE64` | Optional — both Windows secrets enable signed mode | Base64-encoded PFX/P12 code-signing certificate containing its private key |
| `WINDOWS_SIGNING_CERT_PASSWORD` | Optional — both Windows secrets enable signed mode | Password for that PFX/P12 |
| `ANDROID_KEYSTORE_BASE64` | Yes | Base64-encoded Android production JKS/keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Yes | Keystore password |
| `ANDROID_KEY_ALIAS` | Yes | Production signing key alias |
| `ANDROID_KEY_PASSWORD` | Yes | Password for the signing key |

- **Signed Windows mode:** configure both `WINDOWS_SIGNING_CERT_*` secrets.
- **Unsigned Windows fallback:** configure neither Windows secret. The workflow builds the installer without Authenticode signing, records `signed: false`, and marks the update manifest `unsigned: true`.
- **Partial or invalid material fails closed:** setting only one Windows secret, a certificate without a private key, a malformed thumbprint, or a failed signature/timestamp verification stops the Windows job.
- **Android production signing remains mandatory:** the Release workflow never falls back to debug signing. Missing or mismatched Android keystore material stops the Android job.
- Do not place signing material in the repository, workflow files, issue comments, or build artifacts. Only add these values as encrypted GitHub Actions secrets.

## Windows signing flow (signed mode)

1. Build the staged Electron application directory without compiling the installer.
2. Sign the staged `WhaleChat.exe` before Inno Setup embeds it.
3. Build the Inno Setup installer from the signed application.
4. Sign the installer with SHA-256 and a trusted RFC 3161 timestamp.
5. Verify both Authenticode signatures, confirm Windows reports `Valid`, and confirm the signer thumbprint matches the configured certificate.
6. Write `dist/windows-signing-metadata.json` with `signed: true` and the signer thumbprint, then generate `latest.json` with that `signerThumbprint`.

The signing workflow expects a valid code-signing certificate trusted by Windows. A PFX containing no private key, an invalid signature, a certificate mismatch, or a failed timestamp/signature verification stops the release.

## Windows unsigned fallback (no Windows signing secrets)

1. When neither Windows signing secret is set, the Windows job builds the installer with `npm run package` and writes `dist/windows-signing-metadata.json` with `signed: false` and an empty `signerThumbprint`.
2. The release manifest script accepts an unsigned Windows build only when `WHALECHAT_ALLOW_UNSIGNED_WINDOWS=1` is set. It generates `latest.json` with `"unsigned": true` and without `signerThumbprint`.
3. Before publishing, the publish job reads the signing metadata. `signed: true` requires a valid 40-hex thumbprint; `signed: false` requires an empty thumbprint. Missing or inconsistent metadata stops the release instead of publishing a mislabeled artifact.
4. An unsigned installer shows Windows SmartScreen / unknown-publisher warnings. Release notes and the release page must state that the Windows installer is unsigned.
5. An unsigned Windows build embeds no expected publisher thumbprint. Its in-app updater still requires the official GitHub release feed and validates manifest version, URL and SHA-256. Authenticode is not required for an unsigned manifest; if a manifest provides a `signerThumbprint`, the updater verifies the downloaded installer against that publisher (allowing migration to a later signed release). Signed builds continue to require a matching embedded publisher thumbprint and a valid Authenticode signature.

## Android signing flow

1. Require all four Android signing secrets; no debug-signing fallback is permitted in the Release workflow.
2. Decode the keystore to a temporary file with owner-only permissions.
3. Verify that the configured alias exists.
4. Build the release APK.
5. Use `apksigner` to verify the APK signature and compare the APK signer certificate SHA-256 digest with the certificate exported from the configured keystore.
6. Upload the APK only after this exact certificate match succeeds.

## Existing releases

Previously published installers/APKs are not retroactively signed by this workflow. Existing v1.0.0–v1.4.0 Windows installers were published unsigned; Android APKs were signed with the production certificate. The signing gate described here applies to future executions of the production Release workflow.

## Signing later

To switch to signed Windows releases, configure both `WINDOWS_SIGNING_CERT_*` secrets with a Windows-trusted code-signing certificate (for example an OV certificate) and run the Release workflow again. The signed build embeds the signer thumbprint and its updater requires signed manifests. A free open-source option is SignPath Foundation; using it requires workflow integration with SignPath in place of the PFX secrets.

## Validation boundary

The PR CI workflow cannot prove access to production signing keys because those secrets should not be exposed to untrusted pull-request code. CI continues to test unsigned build/install behavior in isolated runners. Actual production signing and timestamp verification execute only in the trusted Release workflow after the required secrets have been configured.

The Release workflow runs the complete test suite in an Ubuntu `verify` job. Its Windows job runs the protocol tests, the Windows Host TLS/WSS subset and the desktop tests before building, matching the Windows-compatible checks used by CI.
