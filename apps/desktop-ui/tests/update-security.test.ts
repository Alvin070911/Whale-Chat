import { describe, expect, it } from "vitest";
import {
  OFFICIAL_RELEASE_FEED_URL,
  isOfficialInstallerUrl,
  isOfficialReleaseFeedUrl,
  isTrustedGitHubAssetResponseUrl,
  validateUpdateManifest,
} from "../electron/update-security.js";

const signer = "0123456789ABCDEF0123456789ABCDEF01234567";
const manifest = {
  version: "2.0.0",
  url: "https://github.com/Alvin070911/Whale-Chat/releases/download/v2.0.0/WhaleChatSetup-2.0.0.exe",
  sha256: "a".repeat(64),
  signerThumbprint: signer,
  notes: "security update",
};

describe("Windows updater trust policy", () => {
  it("accepts only the pinned official release feed and installer URL", () => {
    expect(isOfficialReleaseFeedUrl(OFFICIAL_RELEASE_FEED_URL)).toBe(true);
    expect(isOfficialReleaseFeedUrl("http://github.com/Alvin070911/Whale-Chat/releases/latest/download/latest.json")).toBe(false);
    expect(isOfficialReleaseFeedUrl("https://attacker.example/latest.json")).toBe(false);
    expect(isOfficialReleaseFeedUrl("https://github.com.evil.example/Alvin070911/Whale-Chat/releases/latest/download/latest.json")).toBe(false);
    expect(isOfficialInstallerUrl(manifest.url, manifest.version)).toBe(true);
    expect(isOfficialInstallerUrl("https://attacker.example/WhaleChatSetup-2.0.0.exe", manifest.version)).toBe(false);
  });

  it("keeps signed builds pinned to their embedded Authenticode signer", () => {
    expect(validateUpdateManifest(manifest, signer).ok).toBe(true);
    expect(validateUpdateManifest({ ...manifest, sha256: "" }, signer).ok).toBe(false);
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: "F".repeat(40) }, signer).ok).toBe(false);
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: "" }, signer).ok).toBe(false);
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: undefined }, signer).ok).toBe(false);
  });

  it("allows unsigned builds to consume unsigned manifests by hash only", () => {
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: "" }, "").ok).toBe(true);
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: undefined }, "").ok).toBe(true);
    expect(validateUpdateManifest({ ...manifest, sha256: "" }, "").ok).toBe(false);
  });

  it("lets unsigned builds move to a future signed release", () => {
    expect(validateUpdateManifest(manifest, "").ok).toBe(true);
    expect(validateUpdateManifest({ ...manifest, signerThumbprint: "not-a-thumbprint" }, "").ok).toBe(false);
  });

  it("only trusts HTTPS GitHub asset redirect hosts", () => {
    expect(isTrustedGitHubAssetResponseUrl("https://release-assets.githubusercontent.com/asset")).toBe(true);
    expect(isTrustedGitHubAssetResponseUrl("https://objects.githubusercontent.com/asset")).toBe(true);
    expect(isTrustedGitHubAssetResponseUrl("https://attacker.example/asset")).toBe(false);
    expect(isTrustedGitHubAssetResponseUrl("http://github.com/asset")).toBe(false);
  });
});
