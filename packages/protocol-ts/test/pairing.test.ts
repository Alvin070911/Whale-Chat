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
});
