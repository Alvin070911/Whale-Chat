import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isValidMediaId, mediaReadPath, readMediaFile } from "../electron/media-read.js";

const VALID = "a".repeat(64);
let dirs: string[] = [];

function tempMediaDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-media-read-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("媒体读取 IPC 的 ID 校验与读取边界", () => {
  it("只接受 64 位小写 sha256 媒体 ID", () => {
    expect(isValidMediaId(VALID)).toBe(true);
    for (const bad of [
      "",
      "../etc/passwd",
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      VALID + "/x",
      "..\\" + VALID,
      null,
      undefined,
      123,
      { toString: () => VALID },
    ]) {
      expect(isValidMediaId(bad as unknown)).toBe(false);
    }
  });

  it("拒绝路径穿越与非法 ID，不触碰文件系统", () => {
    const dir = tempMediaDir();
    for (const bad of ["../etc/passwd", "..", VALID + "x", "", "/etc/passwd"]) {
      expect(() => mediaReadPath(dir, bad)).toThrow(/媒体 ID 无效/);
      expect(() => readMediaFile(dir, bad)).toThrow(/媒体 ID 无效/);
    }
    expect(mediaReadPath(dir, VALID)).toBe(path.resolve(dir, VALID));
  });

  it("读取合法媒体字节；缺失或目录/非文件报不存在", () => {
    const dir = tempMediaDir();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    writeFileSync(path.join(dir, VALID), bytes);
    expect(Array.from(readMediaFile(dir, VALID))).toEqual(Array.from(bytes));
    expect(() => readMediaFile(dir, "b".repeat(64))).toThrow(/媒体文件不存在或已被清理/);
    // 同名目录不是合法媒体文件
    const other = "c".repeat(64);
    mkdirSync(path.join(dir, other));
    expect(() => readMediaFile(dir, other)).toThrow(/媒体文件不存在或已被清理/);
  });

  it("超过字节上限时拒绝并给出大小信息", () => {
    const dir = tempMediaDir();
    writeFileSync(path.join(dir, VALID), new Uint8Array(64));
    expect(() => readMediaFile(dir, VALID, 16)).toThrow(/媒体文件过大/);
    expect(() => readMediaFile(dir, VALID, 16)).toThrow(/上限/);
    expect(readMediaFile(dir, VALID, 64)).toHaveLength(64);
  });
});
