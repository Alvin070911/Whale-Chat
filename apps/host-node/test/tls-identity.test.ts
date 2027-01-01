import { createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateHostTlsIdentity } from "../src/tls-identity.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "whale-tls-identity-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Host TLS identity persistence", () => {
  it("generates a self-signed TLS server certificate with a matching private key and stable fingerprint", async () => {
    const directory = temporaryDirectory();
    const first = await loadOrCreateHostTlsIdentity(directory);
    const second = await loadOrCreateHostTlsIdentity(directory);
    const certificate = new X509Certificate(first.cert);
    const privateKey = createPrivateKey(first.key);

    expect(certificate.ca).toBe(false);
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.checkPrivateKey(privateKey)).toBe(true);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.cert).toBe(first.cert);
    expect(second.key).toBe(first.key);
  });

  it("shares concurrent first-start generation for the same data directory", async () => {
    const directory = temporaryDirectory();
    const [first, second] = await Promise.all([
      loadOrCreateHostTlsIdentity(directory),
      loadOrCreateHostTlsIdentity(directory),
    ]);
    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it("refuses to silently replace an incomplete certificate/private-key pair", async () => {
    const directory = temporaryDirectory();
    writeFileSync(path.join(directory, "host-tls.key.pem"), "incomplete", { mode: 0o600 });
    await expect(loadOrCreateHostTlsIdentity(directory)).rejects.toThrow(/incomplete/);
    expect(existsSync(path.join(directory, "host-tls.cert.pem"))).toBe(false);
  });

  it("restricts private-key file permissions on POSIX systems", async () => {
    if (process.platform === "win32") return;
    const directory = temporaryDirectory();
    await loadOrCreateHostTlsIdentity(directory);
    const mode = statSync(path.join(directory, "host-tls.key.pem")).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
