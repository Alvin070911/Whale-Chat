import { decodeSticker } from "./sticker/format";
import {
  ASSETS_DIR,
  DEFAULT_EXPORT_LIMITS,
  ExportError,
  type ExportAssetFailure,
  type ExportAssetRole,
  type ExportLimits,
  type ExportPlan,
  type LoadedAssetMap,
  type LoadedExportAsset,
} from "./export-model";

/** 导出资源：读取字节 → 解 .wstk → 识别真实图片 MIME → 规划 assets/ 路径。 */

const ascii = (bytes: Uint8Array, start: number, length: number): string => {
  let out = "";
  const end = Math.min(bytes.length, start + length);
  for (let index = start; index < end; index += 1) out += String.fromCharCode(bytes[index]!);
  return out;
};

/** 只看文件头识别浏览器可直接显示的位图格式（PNG/JPEG/GIF/WebP/AVIF）。 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6) {
    const gif = ascii(bytes, 0, 6);
    if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return null;
}

export function isImageMime(mime: string): boolean {
  return /^image\/(png|jpeg|jpg|gif|webp|avif|apng)$/i.test(mime);
}

export function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/png":
    case "image/apng":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/avif":
      return "avif";
    default:
      return "bin";
  }
}

export interface DecodedMedia {
  data: Uint8Array;
  mime: string;
}

/** 解出可显示的图片字节：.wstk 表情包先拆容器，再按真实文件头判定 MIME。 */
export function decodeExportMedia(raw: Uint8Array, declaredMime?: string): DecodedMedia {
  let data = raw;
  let mime: string | null = null;
  if (raw.length >= 4 && ascii(raw, 0, 4) === "WSTK") {
    const sticker = decodeSticker(raw);
    if (!sticker) throw new ExportError("表情包容器损坏（WSTK 解析失败）", "media");
    data = sticker.bytes;
    mime = sniffImageMime(data) ?? (isImageMime(sticker.mime) ? sticker.mime : null);
  } else {
    mime = sniffImageMime(data);
  }
  if (!mime && declaredMime && isImageMime(declaredMime)) mime = declaredMime;
  if (!mime) throw new ExportError("不是可显示的图片格式（支持 PNG / JPEG / GIF / WebP / AVIF）", "media");
  return { data, mime };
}

export interface LoadExportMediaOptions {
  /** 只加载这些角色（单独 Markdown 不需要链接卡片的图标/头像）。 */
  onlyRoles?: ReadonlySet<ExportAssetRole>;
  limits?: Partial<ExportLimits>;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface LoadExportMediaResult {
  assets: LoadedAssetMap;
  failures: ExportAssetFailure[];
  totalBytes: number;
  loadedCount: number;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1) + " MB";
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!(timeoutMs > 0)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ExportError("读取超时（" + Math.max(1, Math.round(timeoutMs / 1000)) + " 秒）：" + label, "media")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface LoadMediaFn {
  (mediaId: string): Promise<Uint8Array>;
}

/** 并发读取并解码全部（所需角色的）媒体资源；单张失败记入 failures，超限则整体失败。 */
export async function loadExportMedia(
  plan: ExportPlan,
  loadMedia: LoadMediaFn,
  options: LoadExportMediaOptions = {},
): Promise<LoadExportMediaResult> {
  const limits: ExportLimits = { ...DEFAULT_EXPORT_LIMITS, ...(options.limits ?? {}) };
  const targets = plan.assets.filter((spec) => !options.onlyRoles || options.onlyRoles.has(spec.role));
  if (targets.length > limits.maxAssets) {
    throw new ExportError(
      "本次导出需要 " + targets.length + " 个图片/卡片资源，超过单次导出上限 " + limits.maxAssets + " 个；请减少导出格式或清理会话中的图片后重试",
      "limit",
    );
  }
  if (options.signal?.aborted) throw new ExportError("已取消导出", "aborted");

  const assets: LoadedAssetMap = new Map();
  const failures: ExportAssetFailure[] = [];
  const cached = new Map<string, Promise<Uint8Array>>();
  const counted = new Set<string>();
  let totalBytes = 0;
  let done = 0;
  let nextIndex = 0;
  let fatal: ExportError | null = null;

  const readRaw = (spec: { mediaId: string; label: string }): Promise<Uint8Array> => {
    const existing = cached.get(spec.mediaId);
    if (existing) return existing;
    const task = (async () => {
      if (!/^[a-f0-9]{64}$/.test(spec.mediaId)) {
        throw new ExportError("媒体 ID 无效（" + spec.mediaId.slice(0, 16) + "）", "media");
      }
      const bytes = await withTimeout(Promise.resolve().then(() => loadMedia(spec.mediaId)), limits.mediaTimeoutMs, spec.label);
      if (!(bytes instanceof Uint8Array)) throw new ExportError("媒体读取结果不是字节数据", "media");
      if (bytes.byteLength > limits.maxAssetBytes) {
        throw new ExportError("资源过大（" + formatMb(bytes.byteLength) + "，单张上限 " + formatMb(limits.maxAssetBytes) + "）", "limit");
      }
      if (!counted.has(spec.mediaId)) {
        counted.add(spec.mediaId);
        totalBytes += bytes.byteLength;
      }
      return bytes;
    })();
    cached.set(spec.mediaId, task);
    return task;
  };

  const worker = async (): Promise<void> => {
    while (true) {
      if (fatal) return;
      if (options.signal?.aborted) {
        fatal = fatal ?? new ExportError("已取消导出", "aborted");
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= targets.length) return;
      const spec = targets[index]!;
      let loaded: LoadedExportAsset;
      try {
        const raw = await readRaw(spec);
        if (fatal) return;
        if (totalBytes > limits.maxTotalBytes) {
          fatal = new ExportError(
            "导出资源总大小超过上限 " + formatMb(limits.maxTotalBytes) + "（已读取 " + formatMb(totalBytes) + "）；请先清理大图片或减少会话范围后重试",
            "limit",
          );
          return;
        }
        const decoded = decodeExportMedia(raw, spec.declaredMime);
        const ext = extensionForMime(decoded.mime);
        loaded = {
          spec,
          ok: true,
          mime: decoded.mime,
          data: decoded.data,
          path: ASSETS_DIR + spec.baseName + "." + ext,
        };
      } catch (error) {
        if (error instanceof ExportError && error.code === "aborted") {
          fatal = fatal ?? error;
          return;
        }
        const reason = errorText(error);
        loaded = { spec, ok: false, error: reason };
        failures.push({
          key: spec.key,
          mediaId: spec.mediaId,
          role: spec.role,
          label: spec.label,
          messageNumber: spec.messageNumber,
          reason,
        });
      }
      assets.set(spec.key, loaded);
      done += 1;
      options.onProgress?.(done, targets.length);
    }
  };

  const workers = Math.max(1, Math.min(limits.concurrency, targets.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (fatal) throw fatal;
  if (options.signal?.aborted) throw new ExportError("已取消导出", "aborted");
  failures.sort((a, b) => a.messageNumber - b.messageNumber || a.key.localeCompare(b.key));
  return { assets, failures, totalBytes, loadedCount: assets.size - failures.length };
}
