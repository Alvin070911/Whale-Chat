import {
  KeyObject, createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, hkdfSync, randomBytes, timingSafeEqual,
} from "node:crypto";

import { ProtocolError } from "./errors.js";
import { Json, b64, fromB64 } from "./util.js";

const SESSION_INFO = "whalechat/session/v1";

// X25519 裸密钥的 DER 头（PKCS#8 / SPKI）
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function privateKeyFromBytes(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new ProtocolError("X25519 私钥应为 32 字节", "privateKey");
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyFromBytes(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new ProtocolError("X25519 公钥应为 32 字节", "publicKey");
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "spki",
  });
}

function rawPublicBytes(key: KeyObject): Buffer {
  const der = key.export({ type: "spki", format: "der" }) as Buffer;
  return der.subarray(der.length - 32);
}

/** 本机长期身份密钥（X25519），与 Dart 端同格式。 */
export class WhaleIdentity {
  private constructor(
    readonly privateKeyBytes: Uint8Array,
    readonly publicKeyBytes: Uint8Array,
  ) {}

  static fromPrivateKeyBytes(raw: Uint8Array): WhaleIdentity {
    const key = privateKeyFromBytes(raw);
    const publicBytes = rawPublicBytes(createPublicKey(key));
    return new WhaleIdentity(Uint8Array.from(raw), Uint8Array.from(publicBytes));
  }

  static generate(): WhaleIdentity {
    return WhaleIdentity.fromPrivateKeyBytes(randomBytes(32));
  }

  get publicKeyBase64(): string {
    return b64(this.publicKeyBytes);
  }

  get privateKeyBase64(): string {
    return b64(this.privateKeyBytes);
  }
}

/** X25519 + HKDF-SHA256，产出 64 字节会话密钥（前 32 主机发，后 32 手机发）。 */
export function deriveSessionSecret(
  identity: WhaleIdentity,
  peerPublicKey: Uint8Array,
): Buffer {
  const shared = diffieHellman({
    privateKey: privateKeyFromBytes(identity.privateKeyBytes),
    publicKey: publicKeyFromBytes(peerPublicKey),
  });
  const derived = hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from(SESSION_INFO), 64);
  return Buffer.from(derived);
}

const CLIENT_HELLO_INFO = "whalechat/client-hello/v2";

export function createClientHelloProof(
  masterKey: Uint8Array,
  deviceId: string,
  clientNonce: Uint8Array,
): Buffer {
  if (masterKey.length !== 64 || !deviceId.trim() || clientNonce.length !== 32) {
    throw new ProtocolError("客户端身份验证参数无效", "helloProof");
  }
  return createHmac("sha256", masterKey)
    .update(Buffer.from(CLIENT_HELLO_INFO + "\\0", "utf8"))
    .update(Buffer.from(deviceId, "utf8"))
    .update(Buffer.from([0]))
    .update(Buffer.from(clientNonce))
    .digest();
}

export function verifyClientHelloProof(
  masterKey: Uint8Array,
  deviceId: string,
  clientNonce: Uint8Array,
  proof: Uint8Array,
): boolean {
  if (proof.length !== 32) return false;
  const expected = createClientHelloProof(masterKey, deviceId, clientNonce);
  return timingSafeEqual(expected, Buffer.from(proof));
}

const SESSION_WRAP_INFO = "whalechat/session-wrap/v2";
const MEDIA_TOKEN_INFO = "whalechat/media/v1";

/**
 * Derive a media-only bearer credential. Never use the X25519 master secret
 * itself as an HTTP credential: media transport is separate from WS encryption.
 */
export function deriveMediaToken(masterKey: Uint8Array): Buffer {
  if (masterKey.length !== 64) throw new ProtocolError("会话密钥应为 64 字节", "sessionKey");
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), Buffer.from(MEDIA_TOKEN_INFO), 32));
}

export interface WrappedSessionSecret {
  nonce: string;
  ciphertext: string;
  tag: string;
}

/**
 * Wrap a fresh per-connection 64-byte channel key using the long-term shared
 * secret. The random GCM nonce is independent of SecureChannel's per-connection
 * frame counter; clientNonce is authenticated as AAD to reject stale handshakes.
 */
export function wrapSessionSecret(
  masterKey: Uint8Array,
  sessionKey: Uint8Array,
  clientNonce: Uint8Array,
): WrappedSessionSecret {
  if (masterKey.length !== 64 || sessionKey.length !== 64 || clientNonce.length !== 32) {
    throw new ProtocolError("会话握手参数长度无效", "handshake");
  }
  const wrappingKey = Buffer.from(hkdfSync(
    "sha256", masterKey, Buffer.alloc(0), Buffer.from(SESSION_WRAP_INFO), 32,
  ));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrappingKey, nonce);
  cipher.setAAD(Buffer.from(clientNonce));
  const encrypted = Buffer.concat([cipher.update(Buffer.from(sessionKey)), cipher.final()]);
  return {
    nonce: nonce.toString("base64"),
    ciphertext: encrypted.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function unwrapSessionSecret(
  masterKey: Uint8Array,
  clientNonce: Uint8Array,
  wrapped: WrappedSessionSecret,
): Buffer {
  if (masterKey.length !== 64 || clientNonce.length !== 32) {
    throw new ProtocolError("会话握手参数长度无效", "handshake");
  }
  const nonce = fromB64(wrapped.nonce);
  const ciphertext = fromB64(wrapped.ciphertext);
  const tag = fromB64(wrapped.tag);
  if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length !== 64) {
    throw new ProtocolError("会话握手密文长度无效", "handshake");
  }
  const wrappingKey = Buffer.from(hkdfSync(
    "sha256", masterKey, Buffer.alloc(0), Buffer.from(SESSION_WRAP_INFO), 32,
  ));
  const decipher = createDecipheriv("aes-256-gcm", wrappingKey, nonce);
  decipher.setAAD(Buffer.from(clientNonce));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new ProtocolError("会话握手验证失败", "handshake");
  }
}

export interface SealedFrame { c: number; e: string; m: string }

function nonceFor(counter: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(0, 0);
  nonce.writeBigUInt64BE(BigInt(counter), 4);
  return nonce;
}

/** 配对之后的帧加密：AES-256-GCM + 方向密钥 + 计数器防重放。 */
export class SecureChannel {
  private txCounter = 0;
  private rxCounter = -1;
  private readonly txKey: Buffer;
  private readonly rxKey: Buffer;

  private constructor(masterKey: Buffer, hostSide: boolean) {
    if (masterKey.length !== 64) throw new ProtocolError("会话密钥应为 64 字节", "sessionKey");
    this.txKey = hostSide ? masterKey.subarray(0, 32) : masterKey.subarray(32, 64);
    this.rxKey = hostSide ? masterKey.subarray(32, 64) : masterKey.subarray(0, 32);
  }

  static forHost(masterKey: Buffer | Uint8Array): SecureChannel {
    return new SecureChannel(Buffer.from(masterKey), true);
  }

  static forClient(masterKey: Buffer | Uint8Array): SecureChannel {
    return new SecureChannel(Buffer.from(masterKey), false);
  }

  static isEncrypted(json: Json): boolean {
    return "e" in json && "c" in json;
  }

  seal(frame: Json): SealedFrame {
    const counter = this.txCounter++;
    const nonce = nonceFor(counter);
    const cipher = createCipheriv("aes-256-gcm", this.txKey, nonce);
    const clear = Buffer.from(JSON.stringify(frame), "utf8");
    const encrypted = Buffer.concat([cipher.update(clear), cipher.final()]);
    return {
      c: counter,
      e: encrypted.toString("base64"),
      m: cipher.getAuthTag().toString("base64"),
    };
  }

  open(envelope: Json): Json {
    const counter = envelope["c"];
    const cipherText = envelope["e"];
    const mac = envelope["m"];
    if (typeof counter !== "number" || !Number.isInteger(counter)) {
      throw new ProtocolError("加密帧缺少计数器", "c");
    }
    if (typeof cipherText !== "string" || typeof mac !== "string") {
      throw new ProtocolError("加密帧格式不对", "frame");
    }
    if (counter <= this.rxCounter) {
      throw new ProtocolError(`重放或乱序的帧（c=${counter}）`, "c");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.rxKey, nonceFor(counter));
    decipher.setAuthTag(fromB64(mac));
    let clear: Buffer;
    try {
      clear = Buffer.concat([decipher.update(fromB64(cipherText)), decipher.final()]);
    } catch {
      throw new ProtocolError("解密失败：密钥不匹配或数据被改", "frame");
    }
    this.rxCounter = counter;
    const parsed = JSON.parse(clear.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProtocolError("解密后不是 JSON 对象", "frame");
    }
    return parsed as Json;
  }
}
