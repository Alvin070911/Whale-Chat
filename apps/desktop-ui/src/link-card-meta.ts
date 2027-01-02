import type { LinkCard, LinkCardKind } from "./types";

/** 链接卡片的纯数据推导：桌面卡片渲染与聊天记录导出共用，保证两处标题/品牌/站点一致。 */

export interface Brand {
  key: string;
  bg: string;
  label: string;
  name: string;
}

export const BRANDS: Record<string, Brand> = {
  bilibili: { key: "bilibili", bg: "#fb7299", label: "B", name: "哔哩哔哩" },
  github: { key: "github", bg: "#24292f", label: "GH", name: "GitHub" },
  netease: { key: "netease", bg: "#e60026", label: "♪", name: "网易云音乐" },
  youtube: { key: "youtube", bg: "#ff0033", label: "▶", name: "YouTube" },
  x: { key: "x", bg: "#0f1419", label: "X", name: "X" },
  discord: { key: "discord", bg: "#5865f2", label: "D", name: "Discord" },
  chatgpt: { key: "chatgpt", bg: "#10a37f", label: "AI", name: "ChatGPT" },
  claude: { key: "claude", bg: "#d97757", label: "C", name: "Claude" },
  grok: { key: "grok", bg: "#111111", label: "G", name: "Grok" },
  gemini: { key: "gemini", bg: "#4285f4", label: "✦", name: "Gemini" },
  workbuddy: { key: "workbuddy", bg: "#2b6fff", label: "W", name: "WorkBuddy" },
};

const KIND_BY_SITE: Record<string, LinkCardKind> = {
  bilibili: "video",
  youtube: "video",
  github: "repo",
  netease: "music",
  x: "social",
  discord: "discord",
  chatgpt: "ai",
  claude: "ai",
  grok: "ai",
  gemini: "ai",
  workbuddy: "ai",
};

const KNOWN_KINDS: LinkCardKind[] = ["web", "ai", "video", "repo", "music", "social", "discord"];

export function cleanText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text === "-" || text === "—" || text === "–") return "";
  return text;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    const match = /^https?:\/\/([^/?#]+)/i.exec(String(url ?? ""));
    return match ? match[1].replace(/^www\./i, "").replace(/:\d+$/, "") : "";
  }
}

function hashHue(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

export function brandFor(card: LinkCard): Brand {
  const siteId = String(card.siteId ?? "").trim().toLowerCase();
  if (siteId && BRANDS[siteId]) return BRANDS[siteId];
  const host = (cleanText(card.domain) || hostOf(card.url)).toLowerCase().replace(/^www\./, "");
  const rules: Array<[RegExp, string]> = [
    [/(^|\.)bilibili\.com$|^b23\.tv$|(^|\.)bilibili\.tv$/, "bilibili"],
    [/(^|\.)github\.com$|(^|\.)github\.io$/, "github"],
    [/(^|\.)music\.163\.com$|(^|\.)163cn\.tv$/, "netease"],
    [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, "youtube"],
    [/(^|\.)x\.com$|(^|\.)twitter\.com$|(^|\.)t\.co$/, "x"],
    [/(^|\.)discord\.(gg|com)$/, "discord"],
    [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$|^chat\.openai\.com$/, "chatgpt"],
    [/(^|\.)claude\.ai$|(^|\.)anthropic\.com$/, "claude"],
    [/(^|\.)grok\.com$|(^|\.)x\.ai$/, "grok"],
    [/(^|\.)gemini\.google\.com$|(^|\.)gemini\.com$/, "gemini"],
    [/(^|\.)workbuddy\./, "workbuddy"],
  ];
  for (const [pattern, key] of rules) {
    if (pattern.test(host)) return BRANDS[key];
  }
  // 通用站点：域名哈希色 + 域名首字母（没有域名时才退回站点名首字）
  const seed = host || cleanText(card.siteName) || "链接";
  const first = Array.from(seed.trim())[0] ?? "?";
  return {
    key: "",
    bg: "hsl(" + hashHue(seed) + " 56% 42%)",
    label: first.toUpperCase(),
    name: "",
  };
}

export function kindOfCard(card: LinkCard): LinkCardKind {
  if (card.kind && KNOWN_KINDS.includes(card.kind)) return card.kind;
  const brand = brandFor(card);
  return KIND_BY_SITE[brand.key] ?? "web";
}

export function siteNameOf(card: LinkCard, brand: Brand): string {
  return cleanText(card.siteName) || brand.name || domainOf(card) || "链接";
}

export function domainOf(card: LinkCard): string {
  return (cleanText(card.domain) || hostOf(card.url)).replace(/^www\./i, "");
}

export function titleOf(card: LinkCard, kind: LinkCardKind, siteName: string): string {
  const title = cleanText(card.title);
  if (title) return title;
  if (kind === "video") return "在" + siteName + "上观看";
  if (kind === "music") return "在" + siteName + "上听";
  if (kind === "repo") return siteName;
  if (kind === "social") return "在" + siteName + "上查看";
  if (kind === "discord") return "加入 " + siteName;
  return "打开 " + siteName;
}

export function statsOf(card: LinkCard): string[] {
  return (Array.isArray(card.stats) ? card.stats : []).map(cleanText).filter(Boolean).slice(0, 4);
}

export interface LinkCardPresentation {
  brand: Brand;
  kind: LinkCardKind;
  siteName: string;
  domain: string;
  title: string;
  description: string;
  author: string;
  duration: string;
  stats: string[];
}

/** 导出/长图共用的卡片展示字段，推导规则与聊天里的 LinkCardView 完全一致。 */
export function linkCardPresentation(card: LinkCard): LinkCardPresentation {
  const brand = brandFor(card);
  const kind = kindOfCard(card);
  const siteName = siteNameOf(card, brand);
  return {
    brand,
    kind,
    siteName,
    domain: domainOf(card),
    title: titleOf(card, kind, siteName),
    description: cleanText(card.description),
    author: cleanText(card.author),
    duration: cleanText(card.duration),
    stats: statsOf(card),
  };
}
