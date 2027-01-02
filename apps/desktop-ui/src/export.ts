import {
  DEFAULT_EXPORT_LIMITS,
  ExportError,
  ZIP_IMAGE_NAME,
  ZIP_MARKDOWN_NAME,
  buildExportPlan,
  exportArtifactMime,
  exportArtifactName,
  renderMarkdown,
  type ExportAssetFailure,
  type ExportAssetRole,
  type ExportFormat,
  type ExportLimits,
  type ExportPlan,
  type LoadedAssetMap,
} from "./export-model";
import { loadExportMedia } from "./export-media";
import { renderLongImage, type LongImageFailure } from "./export-image";
import { buildZip, type ZipEntry } from "./export-zip";
import type { ConversationInfo, WhaleMessage } from "./types";

export type { ExportFormat } from "./export-model";
export { exportArtifactMime, exportArtifactName, safeExportBaseName } from "./export-model";

export interface ExportArtifact {
  format: ExportFormat;
  name: string;
  data: Uint8Array;
  mime: string;
}

export interface ExportArtifactError {
  format: ExportFormat;
  message: string;
}

export interface ExportProgress {
  phase: "media" | "markdown" | "image" | "zip";
  label: string;
  done?: number;
  total?: number;
}

export type ExportImageRenderer = (
  conversation: ConversationInfo | null,
  plan: ExportPlan,
  assets: LoadedAssetMap,
  options?: { now?: number },
) => Promise<{ bytes: Uint8Array; failures?: LongImageFailure[] }>;

export interface BuildExportOptions {
  conversation: ConversationInfo | null;
  messages: WhaleMessage[];
  formats: ExportFormat[];
  loadMedia: (mediaId: string) => Promise<Uint8Array>;
  now?: number;
  limits?: Partial<ExportLimits>;
  onProgress?: (progress: ExportProgress) => void;
  signal?: AbortSignal;
  /** 仅测试注入：替换 Canvas 长图渲染。 */
  renderImage?: ExportImageRenderer;
}

export interface BuildExportResult {
  artifacts: ExportArtifact[];
  errors: ExportArtifactError[];
  warnings: string[];
  failures: ExportAssetFailure[];
  stats: { messages: number; assets: number; failedAssets: number; bytes: number };
}

const FORMAT_ORDER: ExportFormat[] = ["zip", "markdown", "image"];

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function shortId(mediaId: string): string {
  return mediaId.length > 12 ? mediaId.slice(0, 12) + "…" : mediaId;
}

function normalizeFormats(formats: ExportFormat[]): ExportFormat[] {
  const wanted = new Set(formats);
  return FORMAT_ORDER.filter((format) => wanted.has(format));
}

function mediaRolesFor(formats: ExportFormat[]): ReadonlySet<ExportAssetRole> | undefined {
  // 长图/ZIP 需要链接卡片的缩略图、图标和头像；单独 Markdown 只引用消息图片、表情包与卡片缩略图。
  if (formats.includes("image") || formats.includes("zip")) return undefined;
  return new Set<ExportAssetRole>(["message-image", "message-sticker", "link-thumb"]);
}

function warningFromFailure(failure: ExportAssetFailure): string {
  return failure.label + "（媒体 " + shortId(failure.mediaId) + "）加载失败：" + failure.reason;
}

function warningFromImageFailure(failure: LongImageFailure): string {
  return failure.label + "（资源 " + failure.key + "）长图渲染失败：" + failure.reason;
}

/**
 * 一次构建所选格式的导出产物：ZIP / 单独 Markdown（内嵌图片）/ 单独长图。
 * 各格式独立报错：例如长图超出画布上限时，已选择的 Markdown 仍可成功导出。
 */
export async function buildExportArtifacts(options: BuildExportOptions): Promise<BuildExportResult> {
  const formats = normalizeFormats(options.formats ?? []);
  const now = options.now ?? Date.now();
  const limits: ExportLimits = { ...DEFAULT_EXPORT_LIMITS, ...(options.limits ?? {}) };
  const base: BuildExportResult = {
    artifacts: [],
    errors: [],
    warnings: [],
    failures: [],
    stats: { messages: 0, assets: 0, failedAssets: 0, bytes: 0 },
  };
  if (formats.length === 0) {
    base.errors.push({ format: "zip", message: "至少选择一种导出格式" });
    return base;
  }
  if (options.signal?.aborted) {
    for (const format of formats) base.errors.push({ format, message: "已取消导出" });
    return base;
  }

  const plan = buildExportPlan(options.conversation, options.messages ?? [], { now });
  base.stats.messages = plan.messageCount;
  options.onProgress?.({ phase: "media", label: "正在读取图片与卡片资源…", done: 0, total: plan.assets.length });

  let media;
  try {
    media = await loadExportMedia(plan, options.loadMedia, {
      onlyRoles: mediaRolesFor(formats),
      limits,
      signal: options.signal,
      onProgress: (done, total) => options.onProgress?.({
        phase: "media",
        label: "正在读取图片与卡片资源 " + done + "/" + total + "…",
        done,
        total,
      }),
    });
  } catch (error) {
    const message = errorMessage(error);
    for (const format of formats) base.errors.push({ format, message: "读取导出资源失败：" + message });
    return base;
  }
  base.failures = media.failures;
  base.warnings = media.failures.map(warningFromFailure);
  base.stats.assets = media.loadedCount;

  const artifactByFormat = new Map<ExportFormat, ExportArtifact>();
  const errorByFormat = new Map<ExportFormat, string>();
  const addError = (format: ExportFormat, message: string) => {
    if (!errorByFormat.has(format)) errorByFormat.set(format, message);
  };

  // 长图（单独长图与 ZIP 共用；失败时两者都给出可定位错误，但不影响单独 Markdown）
  let png: Uint8Array | null = null;
  let pngError: string | null = null;
  const wantImage = formats.includes("image");
  const wantZip = formats.includes("zip");
  const wantMarkdown = formats.includes("markdown");
  if (wantImage || wantZip) {
    options.onProgress?.({ phase: "image", label: "正在生成长图…" });
    try {
      const renderImage = options.renderImage ?? renderLongImage;
      const result = await renderImage(options.conversation, plan, media.assets, { now });
      png = result.bytes;
      const failures = result.failures ?? [];
      if (failures.length) {
        const seen = new Set(media.failures.map((item) => item.key));
        for (const failure of failures) {
          if (seen.has(failure.key)) continue;
          seen.add(failure.key);
          base.warnings.push(warningFromImageFailure(failure));
        }
      }
    } catch (error) {
      pngError = errorMessage(error);
    }
  }

  const encoder = new TextEncoder();

  if (wantZip) {
    if (!png) {
      addError("zip", "生成 ZIP 失败：长图未生成（" + (pngError ?? "未知错误") + "）");
    } else {
      try {
        options.onProgress?.({ phase: "zip", label: "正在打包 ZIP…" });
        const markdown = renderMarkdown(options.conversation, plan, { mode: "relative", assets: media.assets, now });
        const entries: ZipEntry[] = [
          { name: ZIP_MARKDOWN_NAME, data: encoder.encode(markdown) },
          { name: ZIP_IMAGE_NAME, data: png },
        ];
        entries.push({ name: "assets/", data: new Uint8Array(0) });
        const assetFiles = Array.from(media.assets.values())
          .filter((asset) => asset.ok && asset.data && asset.path)
          .sort((a, b) => (a.path ?? "").localeCompare(b.path ?? ""));
        for (const asset of assetFiles) {
          entries.push({ name: asset.path!, data: asset.data! });
        }
        const zip = buildZip(entries, { now });
        artifactByFormat.set("zip", {
          format: "zip",
          name: exportArtifactName("zip", options.conversation),
          data: zip,
          mime: exportArtifactMime("zip"),
        });
      } catch (error) {
        addError("zip", "生成 ZIP 失败：" + errorMessage(error));
      }
    }
  }

  if (wantImage) {
    if (png) {
      artifactByFormat.set("image", {
        format: "image",
        name: exportArtifactName("image", options.conversation),
        data: png,
        mime: exportArtifactMime("image"),
      });
    } else {
      addError("image", "生成长图失败：" + (pngError ?? "未知错误"));
    }
  }

  if (wantMarkdown) {
    options.onProgress?.({ phase: "markdown", label: "正在生成 Markdown…" });
    try {
      // 先按原图体积估算 base64 后的大小，避免为必然超限的会话先拼出巨大字符串再报错。
      const estimatedBytes = Math.ceil((media.totalBytes * 4) / 3);
      if (estimatedBytes > limits.maxEmbeddedBytes) {
        addError(
          "markdown",
          "单独 Markdown 内嵌图片后约 " + (estimatedBytes / (1024 * 1024)).toFixed(1) + " MB（按原图体积估算），超过上限 " + (limits.maxEmbeddedBytes / (1024 * 1024)).toFixed(0) + " MB；请改用完整 ZIP 导出",
        );
      } else {
        const markdown = renderMarkdown(options.conversation, plan, { mode: "embedded", assets: media.assets, now });
        const bytes = encoder.encode(markdown);
        if (bytes.byteLength > limits.maxEmbeddedBytes) {
          addError(
            "markdown",
            "单独 Markdown 内嵌图片后约 " + (bytes.byteLength / (1024 * 1024)).toFixed(1) + " MB，超过上限 " + (limits.maxEmbeddedBytes / (1024 * 1024)).toFixed(0) + " MB；请改用完整 ZIP 导出",
          );
        } else {
          artifactByFormat.set("markdown", {
            format: "markdown",
            name: exportArtifactName("markdown", options.conversation),
            data: bytes,
            mime: exportArtifactMime("markdown"),
          });
        }
      }
    } catch (error) {
      addError("markdown", "生成 Markdown 失败：" + errorMessage(error));
    }
  }

  for (const format of formats) {
    const artifact = artifactByFormat.get(format);
    if (artifact) base.artifacts.push(artifact);
    const message = errorByFormat.get(format);
    if (message) base.errors.push({ format, message });
  }
  base.stats.failedAssets = base.failures.length;
  base.stats.bytes = base.artifacts.reduce((sum, item) => sum + item.data.byteLength, 0);
  return base;
}

/** 供测试/调用方复用的错误类型。 */
export { ExportError };
