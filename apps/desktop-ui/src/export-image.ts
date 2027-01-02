import { dayLabel, hourMinute } from "./format";
import {
  ExportError,
  whoOf,
  type ExportImageBlock,
  type ExportLinkBlock,
  type ExportMessagePlan,
  type ExportPlan,
  type LoadedAssetMap,
  type LoadedExportAsset,
} from "./export-model";
import type { ConversationInfo } from "./types";

/** 长图：纯 Canvas 2D 绘制。图片/表情包/链接卡片缩略图全部来自已读取并解包的字节，经 Blob URL 加载，不再跨域请求 /media。 */

const WIDTH = 760;
const PAD = 32;
const BUBBLE_MAX = WIDTH - PAD * 2 - 60;
const BUBBLE_PAD_X = 14;
const BUBBLE_PAD_Y = 12;
const CONTENT_MAX = BUBBLE_MAX - BUBBLE_PAD_X * 2;
const TITLE_BLOCK = 96;
const BLOCK_GAP = 8;
const LINE_HEIGHT = 23;
const CAPTION_LINE = 19;
const CARD_W = Math.min(420, CONTENT_MAX);
const CARD_VISUAL = 84;
const CARD_PAD = 12;
const MAX_CANVAS_SIDE = 30000;
const MAX_CANVAS_PIXELS = 120_000_000;
const SCALE_MAX = 2;
const SCALE_MIN = 0.5;
const FONT_STACK = "'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif";
const FONT = "15px " + FONT_STACK;
const SMALL = "12px " + FONT_STACK;
const CAPTION_FONT = "13px " + FONT_STACK;
const TITLE_FONT = "600 14px " + FONT_STACK;
const DESC_FONT = "12px " + FONT_STACK;
const TINY = "11px " + FONT_STACK;
const BG = "#12141a";
const ACCENT = "#fb7299";
const MUTED = "#8c93a0";
const OTHER_BUBBLE = "#23262e";
const OTHER_TEXT = "#e8eaf0";
const CARD_BG = "#1b1e25";
const CARD_BORDER = "#303645";

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export interface CanvasFitOptions {
  maxScale?: number;
  minScale?: number;
  maxSide?: number;
  maxPixels?: number;
}

/** 长会话按画布上限自动降采样；仍超出则抛可定位错误，而不是生成空白/损坏 PNG。 */
export function fitLongImageScale(width: number, height: number, options: CanvasFitOptions = {}): number {
  if (!(width > 0) || !(height > 0)) throw new ExportError("长图尺寸无效", "render");
  const maxScale = options.maxScale ?? SCALE_MAX;
  const minScale = options.minScale ?? SCALE_MIN;
  const maxSide = options.maxSide ?? MAX_CANVAS_SIDE;
  const maxPixels = options.maxPixels ?? MAX_CANVAS_PIXELS;
  const bySide = Math.min(maxSide / width, maxSide / height);
  const byArea = Math.sqrt(maxPixels / (width * height));
  const raw = Math.min(maxScale, bySide, byArea);
  if (!Number.isFinite(raw) || raw < minScale - 1e-9) {
    throw new ExportError(
      "长图高度约 " + Math.ceil(height) + " 像素，超过浏览器画布上限（约 " + maxSide + " 像素）；请减少导出范围，或改用 ZIP / Markdown 导出",
      "render",
    );
  }
  return Math.max(minScale, Math.floor(raw * 100) / 100);
}

/** 沿用旧长图的图片框策略：定宽 260，按比例给高度（90–220），绘制时 cover 裁切。 */
export function fitImageBox(imageWidth: number, imageHeight: number, maxWidth = 260, maxHeight = 220): { width: number; height: number } {
  const width = Math.min(maxWidth, 260);
  const ratio = imageWidth > 0 && imageHeight > 0 ? imageHeight / imageWidth : 0.7;
  return { width, height: Math.min(maxHeight, Math.max(90, Math.round(width * ratio))) };
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const rows: string[] = [];
  for (const paragraph of String(text ?? "").split("\n")) {
    let line = "";
    for (const char of Array.from(paragraph)) {
      const next = line + char;
      if (ctx.measureText(next).width > maxWidth && line) {
        rows.push(line);
        line = char;
      } else {
        line = next;
      }
    }
    rows.push(line);
  }
  return rows.length > 0 ? rows : [""];
}

function fitLine(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(0, mid).join("") + "…";
    if (ctx.measureText(candidate).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return chars.slice(0, low).join("") + "…";
}

function clampLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const rows = wrapText(ctx, text, maxWidth);
  if (rows.length <= maxLines) return rows;
  const kept = rows.slice(0, maxLines);
  kept[maxLines - 1] = fitLine(ctx, kept[maxLines - 1] ?? "", maxWidth);
  return kept;
}

function maxLineWidth(ctx: CanvasRenderingContext2D, rows: string[]): number {
  let max = 0;
  for (const row of rows) max = Math.max(max, ctx.measureText(row).width);
  return Math.min(CONTENT_MAX, Math.ceil(max));
}

function drawCover(ctx: CanvasRenderingContext2D, image: HTMLImageElement, x: number, y: number, w: number, h: number, radius: number): void {
  const iw = image.naturalWidth || image.width;
  const ih = image.naturalHeight || image.height;
  if (!(iw > 0) || !(ih > 0)) return;
  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  const sourceRatio = iw / ih;
  const targetRatio = w / h;
  let sx = 0;
  let sy = 0;
  let sw = iw;
  let sh = ih;
  if (sourceRatio > targetRatio) {
    sw = ih * targetRatio;
    sx = (iw - sw) / 2;
  } else {
    sh = iw / targetRatio;
    sy = (ih - sh) / 2;
  }
  ctx.drawImage(image, sx, sy, sw, sh, x, y, w, h);
  ctx.restore();
}

function drawBrandBadge(ctx: CanvasRenderingContext2D, brand: { bg: string; label: string }, x: number, y: number, size: number, radius: number): void {
  ctx.save();
  roundRect(ctx, x, y, size, size, radius);
  ctx.fillStyle = brand.bg;
  ctx.fill();
  const label = brand.label || "?";
  const length = Array.from(label).length;
  const fontSize = Math.max(8, Math.round(size * (length > 1 ? 0.38 : 0.48)));
  ctx.font = "700 " + fontSize + "px " + FONT_STACK;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x + size / 2, y + size / 2 + 1);
  ctx.restore();
}

function drawPlayBadge(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.save();
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.beginPath();
  ctx.arc(cx, cy, 14, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.moveTo(cx - 4, cy - 6);
  ctx.lineTo(cx + 7, cy);
  ctx.lineTo(cx - 4, cy + 6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

interface PositionedBlock {
  width: number;
  height: number;
  draw(ctx: CanvasRenderingContext2D, x: number, y: number): void;
}

interface MessageRow {
  kind: "message";
  height: number;
  mine: boolean;
  label: string;
  bubbleWidth: number;
  bubbleHeight: number;
  blocks: PositionedBlock[];
}

interface DayRow {
  kind: "day";
  height: number;
  text: string;
}

type LaidRow = MessageRow | DayRow;

function toTextBlock(ctx: CanvasRenderingContext2D, text: string, mine: boolean): PositionedBlock {
  ctx.font = FONT;
  const rows = wrapText(ctx, text, CONTENT_MAX);
  const width = maxLineWidth(ctx, rows);
  const height = rows.length * LINE_HEIGHT;
  return {
    width,
    height,
    draw: (target, x, y) => {
      target.save();
      target.font = FONT;
      target.fillStyle = mine ? "#ffffff" : OTHER_TEXT;
      target.textAlign = "left";
      target.textBaseline = "top";
      rows.forEach((row, index) => target.fillText(row, x, y + index * LINE_HEIGHT));
      target.restore();
    },
  };
}

function toImageBlock(ctx: CanvasRenderingContext2D, block: ExportImageBlock, images: Map<string, HTMLImageElement>, mine: boolean): PositionedBlock {
  const image = block.assetKey ? images.get(block.assetKey) : undefined;
  const box = image ? fitImageBox(image.naturalWidth || image.width, image.naturalHeight || image.height) : { width: 260, height: 90 };
  const placeholder = image
    ? ""
    : !block.assetKey
      ? block.role === "sticker" ? "表情包缺失" : "图片缺失"
      : block.role === "sticker" ? "表情包加载失败" : "图片加载失败";
  ctx.font = CAPTION_FONT;
  const captionRows = block.caption ? wrapText(ctx, block.caption, CONTENT_MAX) : [];
  const captionWidth = block.caption ? maxLineWidth(ctx, captionRows) : 0;
  const captionHeight = captionRows.length ? 6 + captionRows.length * CAPTION_LINE : 0;
  return {
    width: Math.max(box.width, captionWidth),
    height: box.height + captionHeight,
    draw: (target, x, y) => {
      target.save();
      if (image) {
        drawCover(target, image, x, y, box.width, box.height, 10);
      } else {
        roundRect(target, x, y, box.width, box.height, 10);
        target.fillStyle = CARD_BG;
        target.fill();
        target.strokeStyle = CARD_BORDER;
        target.lineWidth = 1;
        target.stroke();
        target.font = SMALL;
        target.fillStyle = "#aab2c0";
        target.textAlign = "center";
        target.textBaseline = "middle";
        target.fillText(placeholder, x + box.width / 2, y + box.height / 2);
      }
      if (captionRows.length) {
        target.font = CAPTION_FONT;
        target.fillStyle = mine ? "#ffffff" : OTHER_TEXT;
        target.textAlign = "left";
        target.textBaseline = "top";
        const top = y + box.height + 6;
        captionRows.forEach((row, index) => target.fillText(row, x, top + index * CAPTION_LINE));
      }
      target.restore();
    },
  };
}

function toLinkBlock(ctx: CanvasRenderingContext2D, block: ExportLinkBlock, images: Map<string, HTMLImageElement>): PositionedBlock {
  const meta = block.meta;
  const thumb = block.thumbKey ? images.get(block.thumbKey) : undefined;
  const favicon = block.faviconKey ? images.get(block.faviconKey) : undefined;
  const avatar = block.avatarKey ? images.get(block.avatarKey) : undefined;
  const textWidth = CARD_W - CARD_PAD * 2 - CARD_VISUAL - 12;
  ctx.font = TITLE_FONT;
  const titleRows = clampLines(ctx, meta.title || "链接", textWidth, 2);
  ctx.font = DESC_FONT;
  const descRows = meta.description ? clampLines(ctx, meta.description, textWidth, 2) : [];
  const metaParts = [meta.author, meta.duration, ...meta.stats].filter(Boolean);
  ctx.font = TINY;
  const metaLine = metaParts.length ? fitLine(ctx, metaParts.join(" · "), textWidth) : "";
  const titleHeight = titleRows.length * 19;
  const descHeight = descRows.length ? 4 + descRows.length * 17 : 0;
  const metaHeight = metaLine ? 5 + 15 : 0;
  const rowHeight = Math.max(CARD_VISUAL, titleHeight + descHeight + metaHeight);
  const siteTextRaw = meta.siteName + (meta.domain && meta.domain.toLowerCase() !== meta.siteName.toLowerCase() ? " · " + meta.domain : "");
  const siteText = fitLine(ctx, siteTextRaw, CARD_W - CARD_PAD * 2 - 20);
  const siteHeight = 16;
  const cardHeight = CARD_PAD * 2 + rowHeight + 8 + siteHeight;
  return {
    width: CARD_W,
    height: cardHeight,
    draw: (target, x, y) => {
      target.save();
      roundRect(target, x, y, CARD_W, cardHeight, 12);
      target.fillStyle = CARD_BG;
      target.fill();
      target.strokeStyle = CARD_BORDER;
      target.lineWidth = 1;
      target.stroke();
      const vx = x + CARD_W - CARD_PAD - CARD_VISUAL;
      const vy = y + CARD_PAD;
      if (thumb) {
        drawCover(target, thumb, vx, vy, CARD_VISUAL, CARD_VISUAL, 10);
        if (meta.kind === "video" || meta.kind === "music") drawPlayBadge(target, vx + CARD_VISUAL / 2, vy + CARD_VISUAL / 2);
      } else if ((meta.kind === "repo" || meta.kind === "social") && avatar) {
        drawCover(target, avatar, vx + (CARD_VISUAL - 48) / 2, vy + (CARD_VISUAL - 48) / 2, 48, 48, meta.kind === "social" ? 24 : 12);
      } else {
        drawBrandBadge(target, meta.brand, vx + (CARD_VISUAL - 64) / 2, vy + (CARD_VISUAL - 64) / 2, 64, 12);
      }
      const tx = x + CARD_PAD;
      let ty = y + CARD_PAD;
      target.textAlign = "left";
      target.textBaseline = "top";
      target.font = TITLE_FONT;
      target.fillStyle = "#f5f7fa";
      titleRows.forEach((row, index) => target.fillText(row, tx, ty + index * 19));
      ty += titleRows.length * 19;
      if (descRows.length) {
        ty += 4;
        target.font = DESC_FONT;
        target.fillStyle = "#b9c0cc";
        descRows.forEach((row, index) => target.fillText(row, tx, ty + index * 17));
        ty += descRows.length * 17;
      }
      if (metaLine) {
        ty += 5;
        target.font = TINY;
        target.fillStyle = MUTED;
        target.fillText(metaLine, tx, ty);
      }
      const siteY = y + CARD_PAD + rowHeight + 8;
      if (favicon) drawCover(target, favicon, tx, siteY + 1, 14, 14, 4);
      else drawBrandBadge(target, meta.brand, tx, siteY + 1, 14, 4);
      target.font = TINY;
      target.fillStyle = MUTED;
      target.textAlign = "left";
      target.textBaseline = "top";
      target.fillText(siteText, tx + 20, siteY + 2);
      target.restore();
    },
  };
}

function layoutMessage(ctx: CanvasRenderingContext2D, row: ExportMessagePlan, images: Map<string, HTMLImageElement>): MessageRow {
  const mine = row.message.sender === "pc";
  const blocks: PositionedBlock[] = [];
  for (const block of row.blocks) {
    if (block.type === "text" || block.type === "placeholder") {
      blocks.push(toTextBlock(ctx, block.text, mine));
    } else if (block.type === "image") {
      blocks.push(toImageBlock(ctx, block, images, mine));
    } else if (block.type === "link") {
      blocks.push(toLinkBlock(ctx, block, images));
    }
  }
  let contentWidth = 0;
  let contentHeight = 0;
  blocks.forEach((block, index) => {
    contentWidth = Math.max(contentWidth, block.width);
    contentHeight += block.height + (index > 0 ? BLOCK_GAP : 0);
  });
  const bubbleWidth = Math.max(44, Math.min(BUBBLE_MAX, contentWidth + BUBBLE_PAD_X * 2));
  const bubbleHeight = contentHeight + BUBBLE_PAD_Y * 2;
  const label = whoOf(row.message) + " · " + hourMinute(row.message.ts);
  return { kind: "message", height: 16 + bubbleHeight + 18, mine, label, bubbleWidth, bubbleHeight, blocks };
}

function collectImageKeys(plan: ExportPlan): string[] {
  const keys = new Set<string>();
  for (const row of plan.messages) {
    for (const block of row.blocks) {
      if (block.type === "image" && block.assetKey) keys.add(block.assetKey);
      else if (block.type === "link") {
        if (block.thumbKey) keys.add(block.thumbKey);
        if (block.faviconKey) keys.add(block.faviconKey);
        if (block.avatarKey) keys.add(block.avatarKey);
      }
    }
  }
  return Array.from(keys);
}

async function decodeImageElement(asset: LoadedExportAsset): Promise<HTMLImageElement | null> {
  if (!asset.ok || !asset.data || !asset.mime) return null;
  const copy = new Uint8Array(asset.data.byteLength);
  copy.set(asset.data);
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: asset.mime }));
  try {
    return await new Promise<HTMLImageElement | null>((resolve) => {
      const image = new Image();
      let settled = false;
      const finish = (value: HTMLImageElement | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 10000);
      image.onload = () => finish(image);
      image.onerror = () => finish(null);
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function forEachLimit<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => run()));
}

export interface RenderLongImageOptions {
  now?: number;
}

export interface LongImageFailure {
  key: string;
  label: string;
  reason: string;
}

export interface LongImageResult {
  bytes: Uint8Array;
  width: number;
  height: number;
  scale: number;
  failures: LongImageFailure[];
}

export async function renderLongImage(
  conversation: ConversationInfo | null,
  plan: ExportPlan,
  assets: LoadedAssetMap,
  options: RenderLongImageOptions = {},
): Promise<LongImageResult> {
  if (typeof document === "undefined") throw new ExportError("当前环境不支持 Canvas 绘图", "render");
  const now = options.now ?? plan.now;
  const canvas = document.createElement("canvas");
  const measure = canvas.getContext("2d");
  if (!measure) throw new ExportError("这台机器画不了图（Canvas 不可用）", "render");
  measure.textBaseline = "top";

  // 预载并解码全部所需图片：Blob URL 不跨域，不经过 /media。
  const images = new Map<string, HTMLImageElement>();
  const failures: LongImageFailure[] = [];
  const keys = collectImageKeys(plan);
  await forEachLimit(keys, 4, async (key) => {
    const asset = assets.get(key);
    if (!asset || !asset.ok) return;
    const image = await decodeImageElement(asset);
    if (image) images.set(key, image);
    else failures.push({ key, label: asset.spec.label, reason: "图片解码失败（文件可能损坏）" });
  });
  failures.sort((a, b) => a.key.localeCompare(b.key));
  try {
    if (typeof document !== "undefined" && document.fonts && document.fonts.ready) await document.fonts.ready;
  } catch {
    // 字体没就绪也继续，用系统回退字体
  }

  // 布局
  measure.font = FONT;
  const rows: LaidRow[] = [];
  let lastDay = "";
  for (const row of plan.messages) {
    const day = dayLabel(row.message.ts, now);
    if (day !== lastDay) {
      lastDay = day;
      rows.push({ kind: "day", height: 40, text: day });
    }
    rows.push(layoutMessage(measure, row, images));
  }
  const startY = TITLE_BLOCK + 16;
  const totalHeight = startY + rows.reduce((sum, row) => sum + row.height, 0) + 32;
  const scale = fitLongImageScale(WIDTH, totalHeight);
  canvas.width = Math.max(1, Math.ceil(WIDTH * scale));
  canvas.height = Math.max(1, Math.ceil(totalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ExportError("这台机器画不了图（Canvas 不可用）", "render");
  ctx.scale(scale, scale);
  ctx.textBaseline = "top";

  // 背景与页头（沿用旧导出深色样式）
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, WIDTH, totalHeight);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(0, 0, WIDTH, 4);
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 21px " + FONT_STACK;
  ctx.textAlign = "left";
  ctx.fillText(fitLine(ctx, plan.title || "聊天", WIDTH - PAD * 2), PAD, 38);
  ctx.fillStyle = MUTED;
  ctx.font = SMALL;
  ctx.fillText("鲸聊 · " + new Date(now).toLocaleString("zh-CN") + " · 共 " + plan.messageCount + " 条", PAD, 70);

  let y = startY;
  for (const row of rows) {
    if (row.kind === "day") {
      ctx.fillStyle = MUTED;
      ctx.font = SMALL;
      const width = ctx.measureText(row.text).width;
      ctx.fillText(row.text, WIDTH / 2 - width / 2, y + 12);
      y += row.height;
      continue;
    }
    const left = row.mine ? WIDTH - PAD - row.bubbleWidth : PAD;
    ctx.fillStyle = MUTED;
    ctx.font = SMALL;
    ctx.textAlign = "left";
    const labelWidth = ctx.measureText(row.label).width;
    ctx.fillText(row.label, row.mine ? left + row.bubbleWidth - labelWidth : left, y);
    const top = y + 16;
    ctx.fillStyle = row.mine ? ACCENT : OTHER_BUBBLE;
    roundRect(ctx, left, top, row.bubbleWidth, row.bubbleHeight, 14);
    ctx.fill();
    let contentY = top + BUBBLE_PAD_Y;
    for (const block of row.blocks) {
      block.draw(ctx, left + BUBBLE_PAD_X, contentY);
      contentY += block.height + BLOCK_GAP;
    }
    y += row.height;
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) {
    throw new ExportError(
      "长图生成失败：画布 " + canvas.width + "×" + canvas.height + " 可能超出浏览器上限；请减少导出范围，或改用 ZIP / Markdown 导出",
      "render",
    );
  }
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    width: canvas.width,
    height: canvas.height,
    scale,
    failures,
  };
}
