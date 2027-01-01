import { describe, expect, it } from "vitest";
import { PairingPayload, pairingUri, parsePairing } from "../src/pairing.js";

const fingerprint = "ab".repeat(32);

describe("TLS-bound QR pairing payload", () => {
  it("round-trips the lowercase SHA-256 certificate fingerprint", () => {
    const payload: PairingPayload = {
      host: "192.168.1.20",
      port: 47800,
      token: "pair-token",
      publicKeyBase64: "host-public-key",
      name: "WhaleChat",
      tlsCertSha256Fingerprint: fingerprint,
    };
    const parsed = parsePairing(pairingUri(payload));
    expect(parsed).toEqual(payload);
  });

  it("rejects legacy pairing QR codes without a certificate fingerprint", () => {
    expect(() => parsePairing(
      "whale://pair?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key",
    )).toThrow(/TLS/);
  });

  it("rejects malformed and duplicate certificate fingerprints", () => {
    const base = "whale://pair?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key";
    expect(() => parsePairing(base + "&f=invalid")).toThrow(/TLS/);
    expect(() => parsePairing(base + "&f=" + fingerprint + "&f=" + fingerprint)).toThrow(/TLS/);
  });
  
  it("rejects authority and host injection", () => {
    const query = `?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key&f=${fingerprint}`;
    expect(() => parsePairing("whale://pair.evil" + query)).toThrow(/二维码/);
    expect(() => parsePairing("whale://pair/path" + query)).toThrow(/二维码/);
    expect(() => parsePairing("whale://pair" + query + "#fragment")).toThrow(/二维码/);
    expect(() => parsePairing("not a URL")).toThrow(/二维码/);
  });

  it("requires canonical IPv4 and rejects duplicate identity parameters", () => {
    const base = `whale://pair?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key&f=${fingerprint}`;
    expect(() => parsePairing(base.replace("192.168.1.20", "example.com"))).toThrow(/IPv4/);
    expect(() => parsePairing(base.replace("192.168.1.20", "192.168.001.020"))).toThrow(/IPv4/);
    expect(() => parsePairing(base.replace("192.168.1.20", "256.168.1.20"))).toThrow(/IPv4/);
    expect(() => parsePairing(base + "&h=192.168.1.21")).toThrow(/重复/);
    expect(() => parsePairing(base + "&t=other-token")).toThrow(/重复/);
    expect(() => parsePairing(base + "&k=other-key")).toThrow(/重复/);
    expect(() => parsePairing(base + "&p=47801")).toThrow(/重复/);
    expect(() => parsePairing(base.replace("p=47800", "p=047800"))).toThrow(/端口/);
    expect(() => parsePairing(base.replace("p=47800", "p=%2047800"))).toThrow(/端口/);
  });
});
