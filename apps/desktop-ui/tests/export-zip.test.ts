import { describe, expect, it } from "vitest";
import { buildZip, crc32 } from "../src/export-zip";
import { readZipEntries } from "./helpers/zip-reader";
import { pngBytes } from "./helpers/export-fixtures";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("零依赖 ZIP 打包", () => {
  it("CRC32 与标准向量一致", () => {
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  it("写出可解析的 store ZIP：中文名 UTF-8、assets/ 目录、数据和 CRC 正确", () => {
    const md = "# 鲸聊 · 测试会话\n\n![图片](assets/image-01.png)\n";
    const png = pngBytes(31);
    const zip = buildZip([
      { name: "聊天记录.md", data: encoder.encode(md) },
      { name: "聊天记录长图.png", data: png },
      { name: "assets/", data: new Uint8Array(0) },
      { name: "assets/image-01.png", data: png },
    ], { now: new Date(2027, 0, 2, 12, 34, 56).getTime() });
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual([
      "聊天记录.md",
      "聊天记录长图.png",
      "assets/",
      "assets/image-01.png",
    ]);
    for (const entry of entries) {
      expect(entry.method).toBe(0);
      expect(entry.flags & 0x0800).toBe(0x0800); // UTF-8 文件名
      expect(entry.flags & 0x0008).toBe(0); // 不使用 data descriptor
      expect(crc32(entry.data)).toBe(entry.crc);
    }
    expect(decoder.decode(entries[0]!.data)).toBe(md);
    expect(Array.from(entries[1]!.data)).toEqual(Array.from(png));
    expect(entries[2]!.data.byteLength).toBe(0);
    expect(Array.from(entries[3]!.data)).toEqual(Array.from(png));
    // EOCD 位于末尾且条目数正确
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(zip.byteLength - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(zip.byteLength - 12, true)).toBe(4);
  });

  it("空资源列表仍可打包（仅目录项由调用方决定）", () => {
    const zip = buildZip([{ name: "assets/", data: new Uint8Array(0) }, { name: "空 文件.txt", data: encoder.encode("ok") }]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["assets/", "空 文件.txt"]);
    expect(decoder.decode(entries[1]!.data)).toBe("ok");
  });
});
