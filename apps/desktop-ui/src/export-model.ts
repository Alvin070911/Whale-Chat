import { dayLabel, hourMinute } from "./format";
import { linkCardPresentation, type LinkCardPresentation } from "./link-card-meta";
import type { ConversationInfo, LinkCard, MessageSegment, Payload, WhaleMessage } from "./types";

/** 桌面端聊天记录导出：规划、Markdown 渲染与资源命名。全部纯函数，便于单测。 */

export type ExportFormat = "zip" | "markdown" | "image";

export const MAX_EXPORT_ASSETS = 300;
export const MAX_EXPORT_ASSET_BYTES = 32 * 1024 * 1024;
export const MAX_EXPORT_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_EMBEDDED_MARKDOWN_BYTES = 96 * 1024 * 1024;
export const MAX_EXPORT_MEDIA_TIMEOUT_MS = 15_000;
export const EXPORT_LOAD_CONCURRENCY = 4;

export const ZIP_MARKDOWN_NAME = "聊天记录.md";
export const ZIP_IMAGE_NAME = "聊天记录长图.png";
export const ASSETS_DIR = "assets/";

export type ExportErrorCode = "limit" | "media" | "render" | "markdown" | "zip" | "history" | "aborted";

/** 导出失败时带代码的错误，UI 直接展示 message（含消息序号/媒体短 id 等定位信息）。 */
export class ExportError extends Error {
  readonly code: ExportErrorCode;
  constructor(message: string, code: ExportErrorCode = "render") {
    super(message);
    this.name = "ExportError";
    this.code = code;
  }
}

export interface ExportLimits {
  maxAssets: number;
  maxAssetBytes: number;
  maxTotalBytes: number;
  maxEmbeddedBytes: number;
  mediaTimeoutMs: number;
  concurrency: number;
}

export const DEFAULT_EXPORT_LIMITS: ExportLimits = {
  maxAssets: MAX_EXPORT_ASSETS,
  maxAssetBytes: MAX_EXPORT_ASSET_BYTES,
  maxTotalBytes: MAX_EXPORT_TOTAL_BYTES,
  maxEmbeddedBytes: MAX_EMBEDDED_MARKDOWN_BYTES,
  mediaTimeoutMs: MAX_EXPORT_MEDIA_TIMEOUT_MS,
  concurrency: EXPORT_LOAD_CONCURRENCY,
};

export type ExportAssetRole = "message-image" | "message-sticker" | "link-thumb" | "link-favicon" | "link-avatar";

export interface ExportAssetSpec {
  key: string;
  mediaId: string;
  role: ExportAssetRole;
  /** 不含扩展名；加载成功后由真实 MIME 决定扩展名。 */
  baseName: string;
  declaredMime?: string;
  messageId: string;
  /** 从 1 开始的消息序号，用于报错定位。 */
  messageNumber: number;
  label: string;
}

export interface LoadedExportAsset {
  spec: ExportAssetSpec;
  ok: boolean;
  /** "assets/image-01.png"（仅成功时存在）。 */
  path?: string;
  mime?: string;
  data?: Uint8Array;
  error?: string;
}

export type LoadedAssetMap = Map<string, LoadedExportAsset>;

export interface ExportAssetFailure {
  key: string;
  mediaId: string;
  role: ExportAssetRole;
  label: string;
  messageNumber: number;
  reason: string;
}

export interface ExportTextBlock {
  type: "text";
  text: string;
}

export interface ExportImageBlock {
  type: "image";
  role: "image" | "sticker";
  assetKey?: string;
  caption: string;
  label: string;
}

export interface ExportPlaceholderBlock {
  type: "placeholder";
  text: string;
}

export interface ExportLinkBlock {
  type: "link";
  card: LinkCard;
  meta: LinkCardPresentation;
  thumbKey?: string;
  faviconKey?: string;
  avatarKey?: string;
  label: string;
}

export type ExportBlock = ExportTextBlock | ExportImageBlock | ExportPlaceholderBlock | ExportLinkBlock;

export interface ExportMessagePlan {
  message: WhaleMessage;
  /** 从 1 开始的消息序号（按传入顺序）。 */
  number: number;
  kind: string;
  blocks: ExportBlock[];
  reply?: { sender: string; summary: string };
}

export interface ExportPlan {
  title: string;
  now: number;
  messageCount: number;
  messages: ExportMessagePlan[];
  assets: ExportAssetSpec[];
}

const ROLE_PREFIX: Record<ExportAssetRole, string> = {
  "message-image": "image",
  "message-sticker": "sticker",
  "link-thumb": "link",
  "link-favicon": "link-favicon",
  "link-avatar": "link-avatar",
};

const ROLE_LABEL: Record<ExportAssetRole, string> = {
  "message-image": "图片",
  "message-sticker": "表情包",
  "link-thumb": "链接卡片缩略图",
  "link-favicon": "链接卡片图标",
  "link-avatar": "链接卡片头像",
};

/** 导出时对人名的统一说法，与旧导出保持一致。 */
export function whoOf(message: WhaleMessage): string {
  if (message.sender === "pc") return "电脑";
  if (message.sender === "dsh") return "大肥鱼";
  if (message.sender === "mobile") return "手机";
  return message.sender || "未知";
}

export function kindOfMessage(message: WhaleMessage): string {
  const payload = (message.payload ?? {}) as Payload;
  return (message as { type?: string }).type || payload.type || "text";
}

function isImageMime(mime: string): boolean {
  return /^image\/(png|jpeg|jpg|gif|webp|avif|apng)$/i.test(mime);
}

/** 判断「文件」消息是否应按图片/表情包渲染（与 MessageList 的 looksSticker 对齐）。 */
export function looksLikeImageFile(payload: Payload): boolean {
  const name = String(payload.name ?? "").toLowerCase();
  const mime = String(payload.mimeType ?? "").toLowerCase();
  return (
    /\.(png|jpe?g|gif|webp|apng|avif|wstk)$/i.test(name) ||
    mime.startsWith("image/") ||
    mime === "application/x-wstk"
  );
}

export function isStickerLikeFile(payload: Payload): boolean {
  const name = String(payload.name ?? "").toLowerCase();
  const mime = String(payload.mimeType ?? "").toLowerCase();
  return name.endsWith(".wstk") || mime === "application/x-wstk" || mime === "image/gif" || mime === "image/webp";
}

function hasRenderableLinkSegments(segments: unknown): segments is MessageSegment[] {
  if (!Array.isArray(segments)) return false;
  return segments.some((segment) => {
    if (!segment || typeof segment !== "object") return false;
    const item = segment as { type?: unknown; card?: { url?: unknown } };
    return item.type === "link" && !!item.card && typeof item.card.url === "string" && /^https?:\/\//i.test(item.card.url);
  });
}

function cleanOneLine(value: unknown): string {
  return String(value ?? "").replace(/\s*\n\s*/g, " ").trim();
}

/** 回复/引用预览用的纯文本摘要。 */
export function plainSummary(message: WhaleMessage): string {
  const payload = (message.payload ?? {}) as Payload;
  const kind = kindOfMessage(message);
  let text = "";
  if (kind === "text") {
    if (hasRenderableLinkSegments(payload.segments)) {
      text = payload.segments
        .map((segment) => (segment.type === "text" ? segment.text : segment.type === "link" ? segment.card?.title || segment.card?.url || "" : ""))
        .filter(Boolean)
        .join(" ");
    } else {
      text = payload.text ?? "";
    }
  } else if (kind === "image") text = "[图片]";
  else if (kind === "sticker") text = "[表情包]";
  else if (kind === "video") text = "[视频]";
  else if (kind === "voice") text = "[语音]";
  else if (kind === "file") text = "[文件] " + String(payload.name ?? "");
  else if (kind === "system") text = payload.text ?? "";
  else if (kind.startsWith("call-")) text = "[通话]";
  else text = payload.text ?? "";
  const flat = cleanOneLine(text);
  const chars = Array.from(flat);
  return chars.length > 60 ? chars.slice(0, 60).join("") + "…" : flat;
}

export interface BuildExportPlanOptions {
  now?: number;
}

export function buildExportPlan(
  conversation: ConversationInfo | null,
  messages: WhaleMessage[],
  options: BuildExportPlanOptions = {},
): ExportPlan {
  const now = options.now ?? Date.now();
  const byId = new Map(messages.map((item) => [item.id, item]));
  const assets: ExportAssetSpec[] = [];
  const byRoleAndMedia = new Map<string, ExportAssetSpec>();
  const counters = new Map<string, number>();

  const addAsset = (role: ExportAssetRole, mediaId: string, message: WhaleMessage, messageNumber: number, declaredMime?: string) => {
    const cleanId = String(mediaId ?? "").trim();
    if (!cleanId) return undefined;
    const cacheKey = role + ":" + cleanId;
    const existing = byRoleAndMedia.get(cacheKey);
    if (existing) return existing;
    const prefix = ROLE_PREFIX[role];
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    const spec: ExportAssetSpec = {
      key: "asset-" + (assets.length + 1),
      mediaId: cleanId,
      role,
      baseName: prefix + "-" + String(next).padStart(2, "0"),
      declaredMime: declaredMime && isImageMime(declaredMime) ? declaredMime : undefined,
      messageId: message.id,
      messageNumber,
      label: "第 " + messageNumber + " 条消息的" + ROLE_LABEL[role],
    };
    assets.push(spec);
    byRoleAndMedia.set(cacheKey, spec);
    return spec;
  };

  const planMessage = (message: WhaleMessage, messageNumber: number): ExportMessagePlan => {
    const payload = (message.payload ?? {}) as Payload;
    const kind = kindOfMessage(message);
    const blocks: ExportBlock[] = [];
    const label = "第 " + messageNumber + " 条消息的";
    const declaredMime = typeof payload.mimeType === "string" ? payload.mimeType : undefined;

    const pushImage = (role: "image" | "sticker", caption = "") => {
      const spec = addAsset(role === "sticker" ? "message-sticker" : "message-image", String(payload.mediaId ?? ""), message, messageNumber, declaredMime);
      blocks.push({
        type: "image",
        role,
        assetKey: spec?.key,
        caption: role === "image" ? caption : "",
        label: label + (role === "sticker" ? "表情包" : "图片"),
      });
    };

    const pushLink = (card: LinkCard) => {
      const meta = linkCardPresentation(card);
      const thumb = card.imageMediaId ? addAsset("link-thumb", String(card.imageMediaId), message, messageNumber, undefined) : undefined;
      const favicon = card.faviconMediaId ? addAsset("link-favicon", String(card.faviconMediaId), message, messageNumber, undefined) : undefined;
      const avatar = card.avatarMediaId ? addAsset("link-avatar", String(card.avatarMediaId), message, messageNumber, undefined) : undefined;
      blocks.push({
        type: "link",
        card,
        meta,
        thumbKey: thumb?.key,
        faviconKey: favicon?.key,
        avatarKey: avatar?.key,
        label: label + "链接卡片",
      });
    };

    if (kind === "text") {
      if (hasRenderableLinkSegments(payload.segments)) {
        for (const segment of payload.segments) {
          if (!segment || typeof segment !== "object") continue;
          if (segment.type === "text") {
            const text = String(segment.text ?? "").trim();
            if (text) blocks.push({ type: "text", text });
          } else if (segment.type === "link" && segment.card) {
            pushLink(segment.card);
          }
        }
      } else {
        blocks.push({ type: "text", text: String(payload.text ?? "") });
      }
    } else if (kind === "image") {
      pushImage("image", String(payload.caption ?? ""));
    } else if (kind === "sticker") {
      pushImage("sticker");
    } else if (kind === "file" && looksLikeImageFile(payload)) {
      pushImage(isStickerLikeFile(payload) ? "sticker" : "image");
    } else if (kind === "video") {
      blocks.push({ type: "placeholder", text: "[视频]" });
    } else if (kind === "voice") {
      blocks.push({ type: "placeholder", text: "[语音]" });
    } else if (kind === "file") {
      blocks.push({ type: "placeholder", text: "[文件] " + String(payload.name ?? "") });
    } else if (kind === "system") {
      blocks.push({ type: "placeholder", text: String(payload.text ?? "") || "[系统消息]" });
    } else if (kind.startsWith("call-")) {
      blocks.push({ type: "placeholder", text: "[通话]" });
    } else {
      blocks.push({ type: "placeholder", text: String(payload.text ?? "") || "[" + kind + "]" });
    }

    const source = message.replyTo ? byId.get(message.replyTo) : undefined;
    return {
      message,
      number: messageNumber,
      kind,
      blocks,
      ...(source ? { reply: { sender: whoOf(source), summary: plainSummary(source) } } : {}),
    };
  };

  const planned = messages.map((message, index) => planMessage(message, index + 1));
  return {
    title: conversation?.title ?? "聊天",
    now,
    messageCount: messages.length,
    messages: planned,
    assets,
  };
}

export function safeExportBaseName(title: string | null | undefined): string {
  const cleaned = String(title ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const short = Array.from(cleaned).slice(0, 60).join("");
  return short || "聊天";
}

export function exportArtifactName(format: ExportFormat, conversation: ConversationInfo | null): string {
  const base = safeExportBaseName(conversation?.title);
  if (format === "zip") return base + "-聊天记录.zip";
  if (format === "markdown") return base + "-聊天记录.md";
  return base + "-聊天记录.png";
}

export function exportArtifactMime(format: ExportFormat): string {
  if (format === "zip") return "application/zip";
  if (format === "markdown") return "text/markdown;charset=utf-8";
  return "image/png";
}

function mdEscape(value: string): string {
  return String(value ?? "").replace(/([\\`*_\[\]<>|])/g, "\\$1");
}

/** 链接卡片字段压成单行再转义，避免换行把 blockquote/链接语法截断。 */
function mdCardText(value: string): string {
  return mdEscape(String(value ?? "").replace(/\s*\n\s*/g, " "));
}

function mdUrl(value: string): string {
  return String(value ?? "").trim().replace(/\s/g, "%20").replace(/</g, "%3C").replace(/>/g, "%3E");
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(String(value ?? "").trim());
}

/** 保留聊天文本里的换行：单换行转成 Markdown 硬换行（行尾两空格）。 */
export function mdParagraph(text: string): string {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("  \n");
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    const slice = bytes.subarray(index, Math.min(bytes.length, index + chunk));
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

function shortMediaId(mediaId: string): string {
  return mediaId.length > 12 ? mediaId.slice(0, 12) + "…" : mediaId;
}

function assetSource(asset: LoadedExportAsset | undefined, mode: "relative" | "embedded"): string | null {
  if (!asset?.ok || !asset.data || !asset.mime) return null;
  if (mode === "relative") return asset.path ?? null;
  return "data:" + asset.mime + ";base64," + bytesToBase64(asset.data);
}

function linkCardMarkdown(block: ExportLinkBlock, assets: LoadedAssetMap, mode: "relative" | "embedded"): string {
  const card = block.card;
  const meta = block.meta;
  const url = String(card.url ?? "").trim();
  const titleText = mdCardText(meta.title || "链接");
  const title = isHttpUrl(url) ? "[" + titleText + "](<" + mdUrl(url) + ">)" : titleText;
  const lines: string[] = ["**🔗 " + title + "**"];
  if (meta.description) {
    lines.push("");
    lines.push(mdCardText(meta.description));
  }
  const metaParts = [meta.author, meta.duration, ...meta.stats].filter(Boolean);
  if (metaParts.length) {
    lines.push("");
    lines.push(mdCardText(metaParts.join(" · ")));
  }
  const site = [meta.siteName, meta.domain && meta.domain.toLowerCase() !== meta.siteName.toLowerCase() ? meta.domain : ""].filter(Boolean).join(" · ");
  if (site) {
    lines.push("");
    lines.push(mdCardText(site));
  }
  if (url) {
    lines.push("");
    lines.push("链接：" + (isHttpUrl(url) ? "<" + mdUrl(url) + ">" : mdCardText(url)));
  }
  if (block.thumbKey) {
    const thumb = assets.get(block.thumbKey);
    const src = assetSource(thumb, mode);
    lines.push("");
    if (src) {
      lines.push(isHttpUrl(url) ? "[![缩略图](" + src + ")](<" + mdUrl(url) + ">)" : "![缩略图](" + src + ")");
    } else {
      lines.push("[缩略图加载失败：" + mdEscape(block.label) + "]");
    }
  }
  return lines.map((line) => (line ? "> " + line : ">")).join("\n");
}

export interface RenderMarkdownOptions {
  mode: "relative" | "embedded";
  assets: LoadedAssetMap;
  now?: number;
}

/** Markdown：按天分组；文本与链接卡片按 segments 原顺序输出；图片引用 assets/ 或内嵌 data URI。 */
export function renderMarkdown(
  conversation: ConversationInfo | null,
  plan: ExportPlan,
  options: RenderMarkdownOptions,
): string {
  const now = options.now ?? plan.now;
  const { mode, assets } = options;
  const lines: string[] = [];
  lines.push("# 鲸聊 · " + plan.title);
  lines.push("");
  lines.push("> 导出时间：" + new Date(now).toLocaleString("zh-CN"));
  lines.push("> 共 " + plan.messageCount + " 条消息");
  if (mode === "embedded") {
    lines.push("> 说明：本文件为单独导出的 Markdown，图片与链接卡片缩略图已内嵌，可直接打开查看；原图资源与长图请使用完整 ZIP 包。");
  } else {
    lines.push("> 说明：图片与链接卡片缩略图位于同目录的 " + ASSETS_DIR + " 下；请保持 " + ZIP_MARKDOWN_NAME + " 与 " + ASSETS_DIR + " 的相对位置不变。");
  }
  lines.push("");

  let lastDay = "";
  for (const row of plan.messages) {
    const message = row.message;
    const day = dayLabel(message.ts, now);
    if (day !== lastDay) {
      lastDay = day;
      lines.push("## " + day);
      lines.push("");
    }
    if (row.reply) {
      lines.push("> 回复 " + row.reply.sender + "：" + row.reply.summary.replace(/\n/g, " "));
    }
    lines.push("**" + whoOf(message) + "** · " + hourMinute(message.ts));
    lines.push("");
    for (const block of row.blocks) {
      if (block.type === "text") {
        lines.push(mdParagraph(block.text));
        lines.push("");
      } else if (block.type === "placeholder") {
        lines.push(mdParagraph(block.text));
        lines.push("");
      } else if (block.type === "image") {
        const asset = block.assetKey ? assets.get(block.assetKey) : undefined;
        const src = assetSource(asset, mode);
        const alt = block.role === "sticker" ? "表情包" : "图片";
        if (src) {
          lines.push("![" + alt + "](" + src + ")");
          if (block.caption) {
            lines.push("");
            lines.push(mdParagraph(block.caption));
          }
        } else if (!block.assetKey) {
          lines.push("[" + alt + "]");
        } else {
          lines.push("[" + alt + "加载失败：" + block.label + (asset?.spec.mediaId ? "，媒体 " + shortMediaId(asset.spec.mediaId) : "") + "]");
        }
        if (block.caption && !src) {
          lines.push("");
          lines.push(mdParagraph(block.caption));
        }
        lines.push("");
      } else if (block.type === "link") {
        lines.push(linkCardMarkdown(block, assets, mode));
        lines.push("");
      }
    }
  }
  return lines.join("\n") + "\n";
}
