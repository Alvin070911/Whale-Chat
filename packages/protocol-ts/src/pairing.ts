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

function singleParameter(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) {
    throw new ProtocolError(`配对二维码参数重复: ${name}`, "qr");
  }
  return values[0] ?? null;
}

/** Host currently advertises an IPv4 LAN address; reject authority/path injection and ambiguous IPv4 spellings. */
function isCanonicalIpv4(host: string): boolean {
  const octets = host.split(".");
  return octets.length === 4 && octets.every((octet) =>
    /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255
  );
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
  let uri: URL;
  try {
    uri = new URL(raw.trim());
  } catch {
    throw new ProtocolError("不是鲸聊配对二维码", "qr");
  }
  if (
    uri.protocol !== "whale:" ||
    uri.hostname !== "pair" ||
    uri.username !== "" ||
    uri.password !== "" ||
    uri.port !== "" ||
    uri.pathname !== "" ||
    uri.hash !== ""
  ) {
    throw new ProtocolError("不是鲸聊配对二维码", "qr");
  }

  const host = singleParameter(uri.searchParams, "h");
  const portText = singleParameter(uri.searchParams, "p");
  const token = singleParameter(uri.searchParams, "t");
  const key = singleParameter(uri.searchParams, "k");
  const name = singleParameter(uri.searchParams, "n") ?? "";
  const fingerprints = uri.searchParams.getAll("f");
  const fingerprint = fingerprints[0]?.toLowerCase() ?? "";
  if (!host || !token || !key) throw new ProtocolError("配对二维码缺少主机信息", "qr");
  if (!isCanonicalIpv4(host)) {
    throw new ProtocolError("配对二维码主机地址必须是规范 IPv4 地址", "qr");
  }
  if (fingerprints.length !== 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new ProtocolError("配对二维码缺少或包含无效的 TLS 证书指纹，请重新扫码", "qr");
  }
  const port = portText && /^[1-9][0-9]{0,4}$/.test(portText) ? Number(portText) : Number.NaN;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ProtocolError("配对端口不合法", "qr");
  }
  return {
    host,
    port,
    token,
    publicKeyBase64: key,
    name,
    tlsCertSha256Fingerprint: fingerprint,
  };
}
