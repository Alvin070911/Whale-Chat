import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** 导出时主进程读取本机媒体文件：只接受内容寻址的 64 位 sha256 id，不接受任意路径。 */
export const MAX_MEDIA_READ_BYTES = 32 * 1024 * 1024;
const MEDIA_ID = /^[a-f0-9]{64}$/;

export function isValidMediaId(value: unknown): value is string {
  return typeof value === "string" && MEDIA_ID.test(value);
}

export function mediaReadPath(mediaDir: string, mediaId: unknown): string {
  if (!isValidMediaId(mediaId)) throw new Error("媒体 ID 无效");
  const root = path.resolve(mediaDir);
  const target = path.resolve(root, mediaId);
  // id 已限定为 64 位小写 hex，不含路径分隔符；这里再用父目录校验兜底。
  if (path.dirname(target) !== root) throw new Error("媒体 ID 无效");
  return target;
}

export function readMediaFile(mediaDir: string, mediaId: unknown, maxBytes: number = MAX_MEDIA_READ_BYTES): Uint8Array {
  const file = mediaReadPath(mediaDir, mediaId);
  let size = 0;
  try {
    const info = statSync(file);
    if (!info.isFile()) throw new Error("not-file");
    size = info.size;
  } catch {
    throw new Error("媒体文件不存在或已被清理");
  }
  if (size > maxBytes) {
    throw new Error("媒体文件过大（" + (size / (1024 * 1024)).toFixed(1) + " MB，上限 " + (maxBytes / (1024 * 1024)).toFixed(0) + " MB）");
  }
  return new Uint8Array(readFileSync(file));
}
