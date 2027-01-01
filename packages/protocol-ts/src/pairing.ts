import { ProtocolError } from "./errors.js";

/** QR pairing payload. The certificate fingerprint binds WSS/HTTPS to the scanned host identity. */
export interface PairingPayload {
  host: string;
  port: number;
  token: string;
  publicKeyBase64: string;
  name: string;
  tlsCertSha256Fingerprint: string;
}

export function pairingUri(payload: PairingPayload): string {
  const params = new URLSearchParams({
    h: payload.host,
    p: String(payload.port),
    t: payload.token,
    k: payload.publicKeyBase64,
    f: payload.tlsCertSha256Fingerprint,
    ...(payload.name ? { n: payload.name } : {}),
  });
  return `whale://pair?${params.toString()}`;
}

export function parsePairing(raw: string): PairingPayload {
  const uri = new URL(raw.trim());
  if (uri.protocol !== "whale:" || !uri.href.startsWith("whale://pair")) {
    throw new ProtocolError("不是鲸聊配对二维码", "qr");
  }
  const host = uri.searchParams.get("h");
  const port = Number(uri.searchParams.get("p"));
  const token = uri.searchParams.get("t");
  const key = uri.searchParams.get("k");
  const fingerprints = uri.searchParams.getAll("f");
  const fingerprint = fingerprints[0]?.toLowerCase() ?? "";
  if (!host || !token || !key) throw new ProtocolError("配对二维码缺少主机信息", "qr");
  if (fingerprints.length !== 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new ProtocolError("配对二维码缺少或包含无效的 TLS 证书指纹，请重新扫码", "qr");
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ProtocolError("配对端口不合法", "qr");
  }
  return {
    host,
    port,
    token,
    publicKeyBase64: key,
    name: uri.searchParams.get("n") ?? "",
    tlsCertSha256Fingerprint: fingerprint,
  };
}
