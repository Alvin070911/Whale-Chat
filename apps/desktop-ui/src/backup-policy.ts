import type { BackupIncludes } from "./api";

export interface BackupOptionsInput {
  encrypt: boolean;
  password: string;
  confirmPassword: string;
  includeDeviceIdentity: boolean;
  includeApiKeys: boolean;
}

export type BackupOptionsPlan = {
  password?: string;
  includeDeviceIdentity: boolean;
  includeApiKeys: boolean;
};

/**
 * 创建备份的选项策略（纯函数，UI 与测试共用）：
 * - 加密：密码至少 8 个字符且两次一致；身份默认包含、API 密钥默认不包含；
 * - 未加密：强制排除设备身份、TLS 与所有 API 密钥（不能偷偷包含）。
 */
export function planBackupOptions(input: BackupOptionsInput):
  | { ok: true; plan: BackupOptionsPlan }
  | { ok: false; error: string } {
  if (input.encrypt) {
    if (input.password.length < 8) return { ok: false, error: "备份密码至少需要 8 个字符" };
    if (input.password !== input.confirmPassword) return { ok: false, error: "两次输入的密码不一致" };
    return {
      ok: true,
      plan: {
        password: input.password,
        includeDeviceIdentity: input.includeDeviceIdentity,
        includeApiKeys: input.includeApiKeys,
      },
    };
  }
  if (input.includeApiKeys) return { ok: false, error: "未加密备份不能包含 API 密钥，请先设置密码" };
  if (input.includeDeviceIdentity) return { ok: false, error: "未加密备份不能包含设备身份与配对信息，请先设置密码" };
  return { ok: true, plan: { includeDeviceIdentity: false, includeApiKeys: false } };
}

/** 备份内容的人话摘要（确认弹窗/摘要卡片共用）。 */
export function describeBackupIncludes(includes: BackupIncludes): string {
  const parts = ["数据库", "媒体文件"];
  if (includes.settings) parts.push("设置与人格卡");
  if (includes.deviceIdentity) parts.push("设备身份与 TLS 证书");
  if (includes.apiKeys) parts.push("DeepSeek API 密钥");
  if (includes.calendarCache) parts.push("节假日缓存");
  return parts.join("、");
}

export function formatBackupBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1024) return value + " B";
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
  if (value < 1024 * 1024 * 1024) return (value / 1048576).toFixed(1) + " MB";
  return (value / 1073741824).toFixed(2) + " GB";
}

/** 恢复前必须让用户明确知道的两条提示（不含身份/未加密/含密钥）。 */
export function restoreCaveats(includes: BackupIncludes, encrypted: boolean): string[] {
  const caveats: string[] = [];
  if (!includes.deviceIdentity) caveats.push("备份不含设备身份与 TLS 证书：恢复后手机需要重新扫码配对。");
  if (!encrypted) caveats.push("这是未加密备份：不包含设备身份/TLS 证书与 API 密钥，且无法防止文件被篡改。");
  if (includes.apiKeys) caveats.push("备份包含 DeepSeek API 密钥，请妥善保管备份文件。");
  return caveats;
}
