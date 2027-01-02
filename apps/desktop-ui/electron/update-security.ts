export const OFFICIAL_RELEASE_FEED_URL =
  "https://github.com/Alvin070911/Whale-Chat/releases/latest/download/latest.json";

export interface TrustedUpdateManifest {
  version: string;
  url: string;
  sha256: string;
  signerThumbprint: string;
  notes?: string;
}

export type ManifestValidation =
  | { ok: true; manifest: TrustedUpdateManifest }
  | { ok: false; reason: string };

export function normalizeSignerThumbprint(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, "").toUpperCase() : "";
}

export function isOfficialReleaseFeedUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      !url.port && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === "/Alvin070911/Whale-Chat/releases/latest/download/latest.json";
  } catch {
    return false;
  }
}

export function isOfficialInstallerUrl(value: unknown, version: string): boolean {
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      !url.port && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === `/Alvin070911/Whale-Chat/releases/download/v${version}/WhaleChatSetup-${version}.exe`;
  } catch {
    return false;
  }
}

export function isTrustedGitHubAssetResponseUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.hostname) &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

export function validateUpdateManifest(raw: unknown, expectedSigner: unknown): ManifestValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "更新清单格式无效" };
  }
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === "string" ? value.version : "";
  const url = typeof value.url === "string" ? value.url : "";
  const sha256 = typeof value.sha256 === "string" ? value.sha256.toLowerCase() : "";
  const expected = normalizeSignerThumbprint(expectedSigner);
  const signerThumbprint = normalizeSignerThumbprint(value.signerThumbprint);
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return { ok: false, reason: "更新清单版本号无效" };
  }
  if (!isOfficialInstallerUrl(url, version)) {
    return { ok: false, reason: "更新清单中的安装包地址不是官方 Release 资产" };
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return { ok: false, reason: "更新清单缺少有效 SHA-256" };
  }
  // 有内置发布者指纹的正式构建仍强制指纹匹配；未签名构建没有内置指纹，
  // 接受无签名清单（只校验官方源与 SHA-256），也接受带有效指纹的清单以迁移到未来签名版本。
  if (expected) {
    if (!/^[A-F0-9]{40}$/.test(expected) || signerThumbprint !== expected) {
      return { ok: false, reason: "更新清单签名发布者与当前应用信任的证书不一致" };
    }
  } else if (signerThumbprint && !/^[A-F0-9]{40}$/.test(signerThumbprint)) {
    return { ok: false, reason: "更新清单中的发布者证书指纹无效" };
  }
  return {
    ok: true,
    manifest: {
      version,
      url,
      sha256,
      signerThumbprint,
      ...(typeof value.notes === "string" ? { notes: value.notes } : {}),
    },
  };
}
