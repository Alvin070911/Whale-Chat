# Production release signing

The production Release workflow fails closed when signing material is missing. It must not publish a debug-signed Android APK or an unsigned Windows installer.

## Required GitHub Actions secrets

Configure these in the repository's Actions secrets:

| Secret | Contents |
| --- | --- |
| `WINDOWS_SIGNING_CERT_BASE64` | Base64-encoded PFX/P12 code-signing certificate containing its private key |
| `WINDOWS_SIGNING_CERT_PASSWORD` | Password for that PFX/P12 |
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded Android production JKS/keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Production signing key alias |
| `ANDROID_KEY_PASSWORD` | Password for the signing key |

Do not place signing material in the repository, workflow files, issue comments, or build artifacts. Only add these values as encrypted GitHub Actions secrets.

## Windows signing flow

1. Build the staged Electron application directory without compiling the installer.
2. Sign the staged `WhaleChat.exe` before Inno Setup embeds it.
3. Build the Inno Setup installer from the signed application.
4. Sign the installer with SHA-256 and a trusted RFC 3161 timestamp.
5. Verify both Authenticode signatures, confirm Windows reports `Valid`, and confirm the signer thumbprint matches the configured certificate.
6. Generate `latest.json` only after signing, so its SHA-256 is for the signed installer bytes.

The signing workflow expects a valid code-signing certificate trusted by Windows. A PFX containing no private key, an invalid signature, a certificate mismatch, or a failed timestamp/signature verification stops the release.

## Android signing flow

1. Require all four Android signing secrets; no debug-signing fallback is permitted in the Release workflow.
2. Decode the keystore to a temporary file with owner-only permissions.
3. Verify that the configured alias exists.
4. Build the release APK.
5. Use `apksigner` to verify the APK signature and compare the APK signer certificate SHA-256 digest with the certificate exported from the configured keystore.
6. Upload the APK only after this exact certificate match succeeds.

## Existing releases

Previously published installers/APKs are not retroactively signed by this workflow. Existing v1.3.0/v1.4.0 assets retain their original signature state. The new gate applies to future executions of the production Release workflow.

## Validation boundary

The PR CI workflow cannot prove access to production signing keys because those secrets should not be exposed to untrusted pull-request code. CI continues to test unsigned build/install behavior in isolated runners. Actual production signing and timestamp verification execute only in the trusted Release workflow after the required secrets have been configured.
