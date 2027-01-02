import { describe, expect, it } from "vitest";
import {
  describeBackupIncludes, formatBackupBytes, planBackupOptions, restoreCaveats,
} from "../src/backup-policy";

const allIncludes = { database: true, media: true, settings: true, deviceIdentity: true, apiKeys: false, calendarCache: false };

describe("backup options policy", () => {
  it("加密备份：密码校验，身份默认包含，API 密钥默认不包含", () => {
    const ok = planBackupOptions({ encrypt: true, password: "12345678", confirmPassword: "12345678", includeDeviceIdentity: true, includeApiKeys: false });
    expect(ok).toEqual({ ok: true, plan: { password: "12345678", includeDeviceIdentity: true, includeApiKeys: false } });
    expect(planBackupOptions({ encrypt: true, password: "short", confirmPassword: "short", includeDeviceIdentity: true, includeApiKeys: false })).toEqual({
      ok: false, error: "备份密码至少需要 8 个字符",
    });
    expect(planBackupOptions({ encrypt: true, password: "12345678", confirmPassword: "12345679", includeDeviceIdentity: true, includeApiKeys: false })).toEqual({
      ok: false, error: "两次输入的密码不一致",
    });
  });

  it("未加密备份：强制排除设备身份与 API 密钥", () => {
    const clean = planBackupOptions({ encrypt: false, password: "whatever", confirmPassword: "whatever", includeDeviceIdentity: false, includeApiKeys: false });
    expect(clean).toEqual({ ok: true, plan: { includeDeviceIdentity: false, includeApiKeys: false } });
    const withIdentity = planBackupOptions({ encrypt: false, password: "12345678", confirmPassword: "12345678", includeDeviceIdentity: true, includeApiKeys: false });
    expect(withIdentity.ok).toBe(false);
    const withKey = planBackupOptions({ encrypt: false, password: "12345678", confirmPassword: "12345678", includeDeviceIdentity: false, includeApiKeys: true });
    expect(withKey.ok).toBe(false);
    if (!withKey.ok) expect(withKey.error).toContain("API 密钥");
  });

  it("内容摘要与容量格式", () => {
    expect(describeBackupIncludes(allIncludes)).toBe("数据库、媒体文件、设置与人格卡、设备身份与 TLS 证书");
    expect(describeBackupIncludes({ ...allIncludes, deviceIdentity: false, apiKeys: true, calendarCache: true })).toContain("DeepSeek API 密钥");
    expect(formatBackupBytes(0)).toBe("0 B");
    expect(formatBackupBytes(512)).toBe("512 B");
    expect(formatBackupBytes(2048)).toBe("2.0 KB");
    expect(formatBackupBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("恢复前提示：不含身份/未加密/含密钥必须明确告知", () => {
    expect(restoreCaveats(allIncludes, true)).toEqual([]);
    const noIdentity = restoreCaveats({ ...allIncludes, deviceIdentity: false }, true);
    expect(noIdentity.join("")).toContain("重新扫码配对");
    const plain = restoreCaveats({ ...allIncludes, deviceIdentity: false, apiKeys: false }, false);
    expect(plain.join("")).toContain("未加密");
    const withKey = restoreCaveats({ ...allIncludes, apiKeys: true }, true);
    expect(withKey.join("")).toContain("DeepSeek API 密钥");
  });
});
