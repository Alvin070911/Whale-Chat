/**
 * 链接卡片的 URL 识别、站点登记与 HTML 元数据解析。
 * 纯函数为主，方便单测；网络抓取在 link-preview.ts。
 */
import type { LinkCardKind } from "@whale/protocol";

export interface SiteDef {
  id: string;
  name: string;
  /** 匹配的域名（含子域）；顺序决定优先级 */
  domains: string[];
  /** 展示用域名；短链/别名用（如 youtu.be → youtube.com） */
  displayDomain?: string;
  kind: LinkCardKind;
  color: string;
}

export const SITE_LIST: SiteDef[] = [
  { id: "bilibili", name: "哔哩哔哩", domains: ["bilibili.com", "b23.tv", "bilibili.tv"], displayDomain: "bilibili.com", kind: "video", color: "#fb7299" },
  { id: "github", name: "GitHub", domains: ["github.com", "githubusercontent.com"], displayDomain: "github.com", kind: "repo", color: "#24292f" },
  { id: "netease", name: "网易云音乐", domains: ["music.163.com", "y.music.163.com", "163cn.tv"], displayDomain: "music.163.com", kind: "music", color: "#e60026" },
  { id: "youtube", name: "YouTube", domains: ["youtube.com", "youtu.be", "youtube-nocookie.com"], displayDomain: "youtube.com", kind: "video", color: "#ff0033" },
  { id: "x", name: "X", domains: ["x.com", "twitter.com"], displayDomain: "x.com", kind: "social", color: "#0f1419" },
  { id: "discord", name: "Discord", domains: ["discord.com", "discord.gg", "discordapp.com"], kind: "discord", color: "#5865f2" },
  { id: "chatgpt", name: "ChatGPT", domains: ["chatgpt.com", "chat.openai.com"], displayDomain: "chatgpt.com", kind: "ai", color: "#10a37f" },
  { id: "claude", name: "Claude", domains: ["claude.ai"], displayDomain: "claude.ai", kind: "ai", color: "#d97757" },
  { id: "grok", name: "Grok", domains: ["grok.com", "x.ai"], kind: "ai", color: "#111111" },
  { id: "gemini", name: "Gemini", domains: ["gemini.google.com", "gemini.google"], displayDomain: "gemini.google.com", kind: "ai", color: "#4285f4" },
  { id: "workbuddy", name: "WorkBuddy", domains: ["workbuddy.cn", "workbuddy.ai"], kind: "ai", color: "#2b6fff" },
];

/** 已知站点短链：先跟随跳转，再按落地页重新识别 */
export const SHORT_HOSTS = new Set(["b23.tv", "163cn.tv", "t.co"]);

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function siteForHost(host: string): SiteDef | undefined {
  const h = host.toLowerCase().replace(/^www\./, "");
  for (const site of SITE_LIST) {
    for (const domain of site.domains) {
      if (h === domain || h.endsWith("." + domain)) return site;
    }
  }
  return undefined;
}

export function siteForUrl(url: string): SiteDef | undefined {
  return siteForHost(hostOf(url));
}

export function isShortHost(url: string): boolean {
  return SHORT_HOSTS.has(hostOf(url));
}

// ---------------- URL 识别 ----------------

const TLD_LIST = [
  "com", "cn", "net", "org", "io", "dev", "app", "ai", "co", "me", "tv", "cc", "xyz", "top",
  "info", "biz", "edu", "gov", "site", "online", "store", "shop", "link", "live", "fun", "cloud",
  "tech", "design", "blog", "wiki", "news", "pro", "vip", "club", "work", "art", "mobi", "asia",
  "hk", "tw", "jp", "kr", "uk", "de", "fr", "ru", "us", "ca", "au", "in", "sg", "eu", "nl", "se",
  "no", "fi", "dk", "ch", "at", "be", "it", "es", "pt", "pl", "cz", "tr", "br", "mx", "ar", "id",
  "th", "vn", "ph", "nz", "za", "il", "ae", "sa", "kz", "ua", "by", "ro", "gr", "hu", "ie", "is",
  "lu", "lv", "lt", "ee", "sk", "si", "hr", "rs", "bg", "to", "gg", "ly", "fm", "so", "sh", "ac",
  "la", "im", "ms", "gs", "cx", "vc", "fyi", "page", "tools", "run", "zone", "world", "life", "today",
  "space", "website", "digital", "agency", "solutions", "services", "systems", "network", "email",
  "media", "video", "audio", "photo", "pics", "chat", "social", "community", "team", "group",
  "company", "business", "finance", "capital", "fund", "money", "market", "watch", "style", "fashion",
  "food", "travel", "hotel", "house", "home", "garden", "city", "earth", "nature", "green", "blue",
  "red", "black", "white", "gold", "pink", "cool", "best", "plus", "one", "two", "new", "now", "go",
];
const TLD_RE = TLD_LIST.join("|");
const URL_RE = new RegExp(
  "(?<![A-Za-z0-9])https?:\\/\\/[^\\s<>\"'\\x60]+" +
    "|(?<![A-Za-z0-9@._-])www\\.[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+(?::\\d{2,5})?(?:[/?#][^\\s<>\"'\\x60]*)?" +
    "|(?<![A-Za-z0-9@._/\\\\-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+(?:" + TLD_RE + ")(?::\\d{2,5})?(?:[/?#][^\\s<>\"'\\x60]*)?",
  "gi",
);

export interface UrlMatch {
  start: number;
  end: number;
  /** 原文中的 URL（去掉尾部标点） */
  raw: string;
  /** 规范化后的 http(s) URL */
  url: string;
  hasScheme: boolean;
}

/** 去掉 URL 尾部误吞的句读/括号/引号，但保留成对括号。 */
export function trimUrlTail(input: string): string {
  let s = String(input ?? "");
  const trailingPunct = /[.,;:!?，。；：！？、…"'“”‘’]+$/;
  for (let i = 0; i < 20; i += 1) {
    const before = s;
    s = s.replace(trailingPunct, "");
    const last = s[s.length - 1];
    if (!last) break;
    if (last === ")" && countChar(s, ")") > countChar(s, "(")) s = s.slice(0, -1);
    else if (last === "]" && countChar(s, "]") > countChar(s, "[")) s = s.slice(0, -1);
    else if (last === "}" && countChar(s, "}") > countChar(s, "{")) s = s.slice(0, -1);
    else if ("）】》」』〉".includes(last)) s = s.slice(0, -1);
    if (s === before) break;
  }
  return s;
}

function countChar(text: string, char: string): number {
  let n = 0;
  for (const ch of text) if (ch === char) n += 1;
  return n;
}

export function normalizeUrl(raw: string): { url: string; hasScheme: boolean } | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  const hasScheme = /^https?:\/\//i.test(s);
  if (!hasScheme) {
    s = "https://" + s.replace(/^\/+/, "");
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
    return { url: parsed.toString(), hasScheme };
  } catch {
    return null;
  }
}

/** 从一段文字里按出现顺序抽出 http(s) 链接和裸域名。 */
export function extractUrls(text: string): UrlMatch[] {
  const source = String(text ?? "");
  const matches: UrlMatch[] = [];
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(source)) !== null) {
    const raw = trimUrlTail(match[0]);
    if (!raw) continue;
    const normalized = normalizeUrl(raw);
    if (!normalized) continue;
    matches.push({
      start: match.index,
      end: match.index + raw.length,
      raw,
      url: normalized.url,
      hasScheme: normalized.hasScheme,
    });
  }
  return matches;
}

// ---------------- 资源类型 ----------------

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "svg", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const FILE_EXTS = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "rar", "7z", "tar", "gz", "tgz", "bz2",
  "txt", "md", "csv", "json", "xml", "epub", "apk", "exe", "msi", "dmg", "iso", "mp3", "wav", "m4a",
  "flac", "aac", "ogg", "opus", "wma", "amr", "torrent",
]);
const PAGE_EXTS = new Set(["html", "htm", "xhtml", "shtml", "php", "asp", "aspx", "jsp", "cgi"]);

export type ResourceKind = "image" | "video" | "file";

export function extOfUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = decodeURIComponent(pathname.split("/").pop() ?? "");
    const dot = base.lastIndexOf(".");
    if (dot < 0) return "";
    return base.slice(dot + 1).toLowerCase();
  } catch {
    return "";
  }
}

/** 只按 URL 后缀判断；没有/网页后缀返回 null（后面再按响应类型判断）。 */
export function resourceKindOfUrl(url: string): ResourceKind | null {
  const ext = extOfUrl(url);
  if (!ext || PAGE_EXTS.has(ext)) return null;
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (FILE_EXTS.has(ext)) return "file";
  return null;
}

export function kindFromContentType(contentType: string): ResourceKind | null {
  const ct = contentType.toLowerCase().split(";")[0]!.trim();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "file";
  if (ct === "text/html" || ct === "application/xhtml+xml") return null;
  if (
    ct === "application/pdf" ||
    ct === "application/zip" ||
    ct === "application/x-rar-compressed" ||
    ct === "application/x-7z-compressed" ||
    ct === "application/msword" ||
    ct === "application/vnd.ms-excel" ||
    ct === "application/vnd.ms-powerpoint" ||
    ct.startsWith("application/vnd.openxmlformats-officedocument.") ||
    ct === "application/epub+zip" ||
    ct === "application/vnd.android.package-archive" ||
    ct === "application/x-msdownload" ||
    ct === "application/x-apple-diskimage"
  ) {
    return "file";
  }
  return null;
}

export function isHtmlContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase().split(";")[0]!.trim();
  return ct === "text/html" || ct === "application/xhtml+xml" || ct === "application/xml" || ct === "text/xml";
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip", rar: "application/vnd.rar", "7z": "application/x-7z-compressed",
  tar: "application/x-tar", gz: "application/gzip", tgz: "application/gzip", bz2: "application/x-bzip2",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", xml: "application/xml",
  epub: "application/epub+zip", apk: "application/vnd.android.package-archive",
  exe: "application/vnd.microsoft.portable-executable", msi: "application/x-msi",
  dmg: "application/x-apple-diskimage", iso: "application/x-iso9660-image", torrent: "application/x-bittorrent",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
  ogg: "audio/ogg", opus: "audio/opus", wma: "audio/x-ms-wma", amr: "audio/amr",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v",
};

export function mimeFromName(name: string): string {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function sanitizeFilename(name: string, fallback = "文件"): string {
  let s = String(name ?? "").replace(/[\r\n\t\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
  s = s.replace(/^\.+/, "").slice(0, 120);
  return s || fallback;
}

export function nameFromUrl(url: string, fallback = "文件"): string {
  try {
    const pathname = new URL(url).pathname;
    const raw = decodeURIComponent(pathname.split("/").filter(Boolean).pop() ?? "");
    return sanitizeFilename(raw, fallback);
  } catch {
    return fallback;
  }
}

/** 解析 Content-Disposition 里的文件名（支持 RFC 5987 的 filename*）。 */
export function filenameFromDisposition(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    let value = star[1]!.trim().replace(/^["']|["']$/g, "");
    const parts = value.split("''");
    const encoded = parts.length > 1 ? parts.slice(1).join("''") : value;
    try {
      const decoded = decodeURIComponent(encoded);
      if (decoded) return sanitizeFilename(decoded);
    } catch {
      // 继续尝试普通 filename
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
  if (plain) {
    const raw = (plain[1] ?? plain[2] ?? "").trim();
    if (raw) return sanitizeFilename(raw);
  }
  return undefined;
}

// ---------------- 文本/格式化 ----------------

export function formatCount(value: unknown): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 100000000) {
    const v = (n / 100000000).toFixed(1).replace(/\.0$/, "");
    return v + " 亿";
  }
  if (n >= 10000) {
    const v = (n / 10000).toFixed(1).replace(/\.0$/, "");
    return v + " 万";
  }
  return String(Math.round(n));
}

export function formatDuration(seconds: unknown): string | undefined {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? h + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
}

/** 清理标题/摘要：解码实体、去标签、压空白、限长。 */
export function cleanText(input: unknown, maxLength = 200): string {
  let s = String(input ?? "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  s = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (s.length > maxLength) s = s.slice(0, maxLength - 1).trimEnd() + "…";
  return s;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…", mdash: "—", ndash: "–",
  middot: "·", laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", times: "×", divide: "÷",
  ensp: " ", emsp: " ", thinsp: " ", bull: "•", deg: "°", euro: "€", yen: "¥", pound: "£",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", hearts: "♥", star: "★",
};

export function decodeEntities(input: string): string {
  return String(input ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]{1,31});/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return whole; }
      }
      return whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** 把响应字节解码成文本；尊重 charset（gbk 等）。 */
export function decodeHtml(body: Buffer, contentType: string): string {
  let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ?? "";
  if (!charset) {
    const head = body.subarray(0, 4096).toString("latin1");
    charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1]
      ?? /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w-]+)/i.exec(head)?.[1]
      ?? "";
  }
  try {
    if (charset && !/^utf-?8$/i.test(charset)) {
      return new TextDecoder(charset).decode(body);
    }
  } catch {
    // 不支持的编码按 UTF-8 处理
  }
  return body.toString("utf8");
}

// ---------------- HTML 元数据 ----------------

export interface HtmlMeta {
  title?: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  iconUrl?: string;
  finalUrl: string;
  domain: string;
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function resolveHttpUrl(raw: string | undefined, base: string): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value || /^data:/i.test(value) || /^javascript:/i.test(value)) return undefined;
  try {
    const resolved = new URL(value, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

export function parseHtmlMeta(html: string, finalUrl: string): HtmlMeta {
  const metaTags: Record<string, string> = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) {
    const attrs = parseAttrs(m[0]);
    const key = (attrs.property || attrs.name || attrs.itemprop || "").toLowerCase();
    const content = attrs.content;
    if (key && content && !(key in metaTags)) metaTags[key] = content;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const ogTitle = metaTags["og:title"] || metaTags["twitter:title"] || "";
  const rawTitle = ogTitle || titleTag;
  const description = metaTags["og:description"] || metaTags["twitter:description"] || metaTags["description"] || "";
  const siteName = metaTags["og:site_name"] || metaTags["application-name"] || "";
  const imageRaw = metaTags["og:image:secure_url"] || metaTags["og:image"] || metaTags["og:image:url"] || metaTags["twitter:image"] || metaTags["twitter:image:src"] || "";
  let iconRaw = "";

  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = parseAttrs(m[0]);
    const rel = (attrs.rel || "").toLowerCase();
    if (!iconRaw && rel.split(/\s+/).some((part) => part === "icon" || part === "shortcut" || part === "apple-touch-icon" || part === "apple-touch-icon-precomposed")) {
      iconRaw = attrs.href || "";
    }
  }

  let domain = "";
  try {
    domain = new URL(finalUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    domain = "";
  }
  return {
    title: cleanText(rawTitle, 180) || undefined,
    description: cleanText(description, 320) || undefined,
    siteName: cleanText(siteName, 80) || undefined,
    imageUrl: resolveHttpUrl(imageRaw, finalUrl),
    iconUrl: resolveHttpUrl(iconRaw, finalUrl),
    finalUrl,
    domain,
  };
}

/** 明显是错误/登录/风控页的标题，不应该做成卡片。 */
export function looksLikeErrorTitle(title: string): boolean {
  const s = String(title ?? "").trim();
  if (!s) return true;
  return /^(?:404|403|401|500|502|503)\b|not found|access denied|just a moment|attention required|verify you are human|enable javascript|app unavailable|unavailable in region|log ?in|sign ?in|登录|请登录|人机验证|安全验证|访问受限|页面不存在|出错|错误/i.test(s);
}

export function cleanCardUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}
