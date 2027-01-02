import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  WhaleIdentity, SecureChannel, deriveSessionSecret, deriveMediaToken,
  wrapSessionSecret, unwrapSessionSecret, createClientHelloProof, verifyClientHelloProof,
} from "../src/index.js";
import { VECTOR } from "./vectors.js";

const b64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

describe("安全通道（与 Dart 端字节兼容）", () => {
  const host = WhaleIdentity.fromPrivateKeyBytes(b64(VECTOR.hostPrivate));
  const phone = WhaleIdentity.fromPrivateKeyBytes(b64(VECTOR.phonePrivate));

  it("同一私钥推出同样的公钥", () => {
    expect(host.publicKeyBase64).toBe(VECTOR.hostPublic);
    expect(phone.publicKeyBase64).toBe(VECTOR.phonePublic);
  });

  it("X25519 + HKDF 得到的会话密钥与 Dart 一致", () => {
    const master = deriveSessionSecret(host, phone.publicKeyBytes);
    expect(master.toString("base64")).toBe(VECTOR.master);

    const reverse = deriveSessionSecret(phone, host.publicKeyBytes);
    expect(reverse.toString("base64")).toBe(VECTOR.master);
  });

  it("同样的密钥和计数器，加密结果与 Dart 逐字节一致", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const channel = SecureChannel.forHost(master);
    const sealed = channel.seal({ v: 1, type: "ping", body: {} });
    expect(sealed).toEqual(VECTOR.sealed);
  });

  it("能解开 Dart 端加密的帧", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const phoneSide = SecureChannel.forClient(master);
    expect(phoneSide.open(VECTOR.sealed)).toEqual({ v: 1, type: "ping", body: {} });
  });

  it("篡改密文会被拒绝", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const phoneSide = SecureChannel.forClient(master);
    const tampered = {
      ...VECTOR.sealed,
      e: Buffer.from(
        Buffer.from(VECTOR.sealed.e, "base64").map((b) => b ^ 0xff),
      ).toString("base64"),
    };
    expect(() => phoneSide.open(tampered)).toThrow();
  });

  it("重放同一帧会被拒绝", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const phoneSide = SecureChannel.forClient(master);
    phoneSide.open(VECTOR.sealed);
    expect(() => phoneSide.open(VECTOR.sealed)).toThrow();
  });

  it("主机与手机的往返", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const hostSide = SecureChannel.forHost(master);
    const phoneSide = SecureChannel.forClient(master);
    const reply = phoneSide.seal({ v: 1, type: "pong", body: {} });
    expect(hostSide.open(reply)).toEqual({ v: 1, type: "pong", body: {} });
  });

  it("每次连接使用新随机会话密钥，旧握手不能跨连接重放", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const clientNonceA = randomBytes(32);
    const clientNonceB = randomBytes(32);
    const sessionA = randomBytes(64);
    const sessionB = randomBytes(64);
    const wrappedA = wrapSessionSecret(master, sessionA, clientNonceA);
    const wrappedB = wrapSessionSecret(master, sessionB, clientNonceB);

    expect(unwrapSessionSecret(master, clientNonceA, wrappedA)).toEqual(sessionA);
    expect(unwrapSessionSecret(master, clientNonceB, wrappedB)).toEqual(sessionB);
    expect(wrappedA.nonce).not.toBe(wrappedB.nonce);
    expect(() => unwrapSessionSecret(master, clientNonceB, wrappedA)).toThrow();
    expect(() => unwrapSessionSecret(master, clientNonceA, {
      ...wrappedA,
      ciphertext: Buffer.from(randomBytes(64)).toString("base64"),
    })).toThrow();
  });

  it("paired-device hello proof binds the device ID and fresh client nonce", () => {
    const master = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
    const nonce = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 32));
    const proof = createClientHelloProof(master, "device-test", nonce);
    expect(proof.toString("base64")).toBe("DfmzJI4wf5OG99/2OYN9adSyxJ4NRQwzlS/Eb9KjAvI=");
    expect(verifyClientHelloProof(master, "device-test", nonce, proof)).toBe(true);
    expect(verifyClientHelloProof(master, "other-device", nonce, proof)).toBe(false);
    expect(verifyClientHelloProof(master, "device-test", randomBytes(32), proof)).toBe(false);
    expect(verifyClientHelloProof(master, "device-test", nonce, randomBytes(32))).toBe(false);
  });

  it("媒体 Bearer Token 与长期共享密钥分离且具有独立用途", () => {
    const master = Buffer.from(VECTOR.master, "base64");
    const token = deriveMediaToken(master);
    expect(token).toHaveLength(32);
    expect(token).not.toEqual(master);
    expect(token).not.toEqual(master.subarray(0, 32));
    expect(token).not.toEqual(master.subarray(32, 64));
    expect(deriveMediaToken(master)).toEqual(token);
  });
});
