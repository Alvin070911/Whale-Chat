import { createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generate } from "selfsigned";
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

  it("rejects a certificate paired with a different private key", async () => {
    const firstDirectory = temporaryDirectory();
    const secondDirectory = temporaryDirectory();
    const first = await loadOrCreateHostTlsIdentity(firstDirectory);
    const second = await loadOrCreateHostTlsIdentity(secondDirectory);

    writeFileSync(path.join(firstDirectory, "host-tls.key.pem"), second.key, { mode: 0o600 });
    await expect(loadOrCreateHostTlsIdentity(firstDirectory)).rejects.toThrow(/do not form a valid self-signed server identity/);
    expect(first.fingerprint).not.toBe(second.fingerprint);
  });

  it("rejects expired host certificates instead of silently rotating the pin", async () => {
    const directory = temporaryDirectory();
    const generated = await generate(
      [{ name: "commonName", value: "whalechat.local" }],
      {
        keyType: "ec",
        curve: "P-256",
        algorithm: "sha256",
        notBeforeDate: new Date("2020-01-01T00:00:00.000Z"),
        notAfterDate: new Date("2021-01-01T00:00:00.000Z"),
        extensions: [
          { name: "basicConstraints", cA: false, critical: true },
          { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
          { name: "extKeyUsage", serverAuth: true },
        ],
      },
    );
    writeFileSync(path.join(directory, "host-tls.key.pem"), generated.private, { mode: 0o600 });
    writeFileSync(path.join(directory, "host-tls.cert.pem"), generated.cert);
    await expect(loadOrCreateHostTlsIdentity(directory)).rejects.toThrow(/not currently valid/);
  });

  it("rejects symlinked TLS identity files on POSIX systems", async () => {
    if (process.platform === "win32") return;
    const sourceDirectory = temporaryDirectory();
    const targetDirectory = temporaryDirectory();
    const source = await loadOrCreateHostTlsIdentity(sourceDirectory);
    symlinkSync(path.join(sourceDirectory, "host-tls.key.pem"), path.join(targetDirectory, "host-tls.key.pem"));
    writeFileSync(path.join(targetDirectory, "host-tls.cert.pem"), source.cert);
    await expect(loadOrCreateHostTlsIdentity(targetDirectory)).rejects.toThrow(/regular files, not symlinks/);
  });

  it("rejects a certificate-only partial identity", async () => {
    const directory = temporaryDirectory();
    writeFileSync(path.join(directory, "host-tls.cert.pem"), "incomplete");
    await expect(loadOrCreateHostTlsIdentity(directory)).rejects.toThrow(/incomplete/);
    expect(existsSync(path.join(directory, "host-tls.key.pem"))).toBe(false);
  });

  it("restricts private-key file permissions on POSIX systems", async () => {
    if (process.platform === "win32") return;
    const directory = temporaryDirectory();
    await loadOrCreateHostTlsIdentity(directory);
    const mode = statSync(path.join(directory, "host-tls.key.pem")).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
