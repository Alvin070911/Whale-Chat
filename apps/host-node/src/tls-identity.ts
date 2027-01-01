import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { generate } from "selfsigned";

export interface HostTlsIdentity {
  key: string;
  cert: string;
  fingerprint: string;
}

const pendingByRoot = new Map<string, Promise<HostTlsIdentity>>();
const CERTIFICATE_VALIDITY_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export function loadOrCreateHostTlsIdentity(rootDirectory: string): Promise<HostTlsIdentity> {
  const root = path.resolve(rootDirectory);
  const pending = pendingByRoot.get(root);
  if (pending) return pending;

  const operation = loadOrCreate(root);
  pendingByRoot.set(root, operation);
  void operation.finally(() => {
    if (pendingByRoot.get(root) === operation) pendingByRoot.delete(root);
  }).catch(() => undefined);
  return operation;
}

async function loadOrCreate(root: string): Promise<HostTlsIdentity> {
  mkdirSync(root, { recursive: true });
  const keyPath = path.join(root, "host-tls.key.pem");
  const certPath = path.join(root, "host-tls.cert.pem");
  const hasKey = existsSync(keyPath);
  const hasCert = existsSync(certPath);

  if (hasKey !== hasCert) {
    throw new Error("Host TLS identity is incomplete; refusing to silently replace a missing certificate or private key");
  }

  if (!hasKey) {
    const now = Date.now();
    const generated = await generate(
      [{ name: "commonName", value: "whalechat.local" }],
      {
        keyType: "ec",
        curve: "P-256",
        algorithm: "sha256",
        notBeforeDate: new Date(now - 60_000),
        notAfterDate: new Date(now + CERTIFICATE_VALIDITY_MS),
        extensions: [
          { name: "basicConstraints", cA: false, critical: true },
          { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
          { name: "extKeyUsage", serverAuth: true },
          {
            name: "subjectAltName",
            altNames: [
              { type: 2, value: "whalechat.local" },
              { type: 7, ip: "127.0.0.1" },
            ],
          },
        ],
      },
    );

    let createdKey = false;
    try {
      writeFileSync(keyPath, generated.private, { encoding: "utf8", flag: "wx", mode: 0o600 });
      createdKey = true;
      writeFileSync(certPath, generated.cert, { encoding: "utf8", flag: "wx", mode: 0o644 });
    } catch (error) {
      if (createdKey) rmSync(keyPath, { force: true });
      throw error;
    }
  }

  return readAndValidate(keyPath, certPath);
}

function readAndValidate(keyPath: string, certPath: string): HostTlsIdentity {
  for (const file of [keyPath, certPath]) {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("Host TLS identity files must be regular files, not symlinks");
    }
  }

  // POSIX data directories are private; repair an overly broad key mode before use.
  // Windows relies on the inherited ACL of the per-user AppData directory.
  if (process.platform !== "win32") {
    chmodSync(keyPath, 0o600);
    if ((statSync(keyPath).mode & 0o077) !== 0) {
      throw new Error("Host TLS private key permissions are too broad");
    }
  }

  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  const x509 = new X509Certificate(cert);
  const privateKey = createPrivateKey(key);
  const now = Date.now();
  const validFrom = Date.parse(x509.validFrom);
  const validTo = Date.parse(x509.validTo);

  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
    throw new Error("Host TLS certificate is not currently valid; explicit certificate rotation and device re-pairing are required");
  }
  if (x509.ca || !x509.verify(x509.publicKey) || !x509.checkPrivateKey(privateKey)) {
    throw new Error("Host TLS certificate and private key do not form a valid self-signed server identity");
  }

  return {
    key,
    cert,
    fingerprint: createHash("sha256").update(x509.raw).digest("hex"),
  };
}
