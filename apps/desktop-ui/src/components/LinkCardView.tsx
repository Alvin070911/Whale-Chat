import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { mediaUrl } from "../api";
import type { LinkCard, LinkCardKind, MessageSegment } from "../types";

/**
 * 链接卡片（contract v1.3.0）：参考微信的紧凑卡 + 视频/仓库/音乐/社交/邀请/文件等定制模板。
 * 所有图片/图标只通过 mediaId 走现有 /media（主机本地缓存），不发起任何外部请求。
 * 无图、favicon 缺省或图片加载失败时，统一用品牌色 + 首字母徽标兜底。
 */

interface Brand {
  key: string;
  bg: string;
  label: string;
  name: string;
}

const BRANDS: Record<string, Brand> = {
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

/** 仅允许打开 http(s)，避免 javascript: 之类的协议；Electron 里走系统浏览器。 */
export function openLinkUrl(raw: string): void {
  const target = String(raw ?? "").trim();
  if (!/^https?:\/\//i.test(target)) return;
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    if (typeof window !== "undefined" && window.whale?.openExternal) {
      void window.whale.openExternal(target).catch(() => undefined);
      return;
    }
    if (typeof window !== "undefined") window.open(target, "_blank", "noopener,noreferrer");
  } catch {
    // 非法 URL 直接忽略，不能把卡片变成崩溃点
  }
}

function cleanText(value: unknown): string {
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

function brandFor(card: LinkCard): Brand {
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

function kindOfCard(card: LinkCard): LinkCardKind {
  if (card.kind && KNOWN_KINDS.includes(card.kind)) return card.kind;
  const brand = brandFor(card);
  return KIND_BY_SITE[brand.key] ?? "web";
}

function siteNameOf(card: LinkCard, brand: Brand): string {
  return cleanText(card.siteName) || brand.name || domainOf(card) || "链接";
}

function domainOf(card: LinkCard): string {
  return (cleanText(card.domain) || hostOf(card.url)).replace(/^www\./i, "");
}

function titleOf(card: LinkCard, kind: LinkCardKind, siteName: string): string {
  const title = cleanText(card.title);
  if (title) return title;
  if (kind === "video") return "在" + siteName + "上观看";
  if (kind === "music") return "在" + siteName + "上听";
  if (kind === "repo") return siteName;
  if (kind === "social") return "在" + siteName + "上查看";
  if (kind === "discord") return "加入 " + siteName;
  return "打开 " + siteName;
}

function statsOf(card: LinkCard): string[] {
  return (Array.isArray(card.stats) ? card.stats : []).map(cleanText).filter(Boolean).slice(0, 4);
}

function BrandBadge({ brand, size, radius }: { brand: Brand; size: number; radius?: number }) {
  return (
    <span
      className="lc-brand"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: radius ?? Math.max(3, Math.round(size * 0.2)),
        background: brand.bg,
        fontSize: Math.max(7, Math.round(size * (Array.from(brand.label).length > 1 ? 0.36 : 0.48))),
      }}
    >
      {brand.label}
    </span>
  );
}

function SafeImage({
  mediaId,
  className,
  alt = "",
  fallback,
}: {
  mediaId?: string | null;
  className?: string;
  alt?: string;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [mediaId]);
  if (!mediaId || failed) return <>{fallback}</>;
  return (
    <img
      className={className}
      src={mediaUrl(mediaId)}
      alt={alt}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function SiteRow({ card, brand, siteName, domain }: { card: LinkCard; brand: Brand; siteName: string; domain: string }) {
  const showDomain = !!domain && siteName.trim().toLowerCase() !== domain.toLowerCase();
  return (
    <div className="lc-site">
      <SafeImage
        mediaId={card.faviconMediaId}
        className="lc-favicon"
        fallback={<BrandBadge brand={brand} size={16} radius={4} />}
      />
      <span className="lc-site-name">{siteName}</span>
      {showDomain ? (
        <>
          <span className="lc-dot" aria-hidden="true">·</span>
          <span className="lc-site-domain">{domain}</span>
        </>
      ) : null}
    </div>
  );
}

function MetaRow({ items }: { items: Array<string | undefined | null> }) {
  const parts = items.map(cleanText).filter(Boolean);
  if (!parts.length) return null;
  return <div className="lc-meta">{parts.join(" · ")}</div>;
}

function PlayBadge({ small = false }: { small?: boolean }) {
  return (
    <span className={"lc-play" + (small ? " small" : "")} aria-hidden="true">
      <i />
    </span>
  );
}

function Thumb({ card, brand }: { card: LinkCard; brand: Brand }) {
  if (!card.imageMediaId) return null;
  return (
    <div className="lc-thumb">
      <SafeImage
        mediaId={card.imageMediaId}
        className="lc-img"
        fallback={<BrandBadge brand={brand} size={64} radius={8} />}
      />
    </div>
  );
}

export function LinkCardView({ card }: { card: LinkCard }) {
  const brand = brandFor(card);
  const kind = kindOfCard(card);
  const siteName = siteNameOf(card, brand);
  const domain = domainOf(card);
  const title = titleOf(card, kind, siteName);
  const description = cleanText(card.description);
  const author = cleanText(card.author);
  const duration = cleanText(card.duration);
  const stats = statsOf(card);
  const style = { "--lc-brand": brand.bg } as CSSProperties;

  let body: ReactNode;
  if (kind === "video") {
    body = (
      <>
        <div className="lc-video-cover">
          {card.imageMediaId ? (
            <SafeImage
              mediaId={card.imageMediaId}
              className="lc-cover-img"
              fallback={
                <div className="lc-video-fallback">
                  <span className="lc-video-initial">{brand.label}</span>
                </div>
              }
            />
          ) : (
            <div className="lc-video-fallback">
              <span className="lc-video-initial">{brand.label}</span>
            </div>
          )}
          <PlayBadge />
        </div>
        <div className="lc-video-body">
          <div className="lc-title">{title}</div>
          <MetaRow items={[author, duration, ...stats]} />
          <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
        </div>
      </>
    );
  } else if (kind === "repo") {
    body = (
      <div className="lc-repo-body">
        <div className="lc-repo-head">
          <div className="lc-avatar">
            <SafeImage
              mediaId={card.avatarMediaId}
              className="lc-img"
              fallback={<BrandBadge brand={brand} size={36} radius={8} />}
            />
          </div>
          <div className="lc-title lc-repo-name">{title}</div>
        </div>
        {description ? <div className="lc-desc lc-clamp-2">{description}</div> : null}
        <MetaRow items={stats} />
        <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
      </div>
    );
  } else if (kind === "music") {
    body = (
      <div className="lc-music-body">
        <div className="lc-cover72">
          {card.imageMediaId ? (
            <SafeImage
              mediaId={card.imageMediaId}
              className="lc-img"
              fallback={<BrandBadge brand={brand} size={72} radius={10} />}
            />
          ) : (
            <BrandBadge brand={brand} size={72} radius={10} />
          )}
          <PlayBadge small />
        </div>
        <div className="lc-main">
          <div className="lc-title">{title}</div>
          {author ? <div className="lc-author">{author}</div> : null}
          <MetaRow items={stats} />
          <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
        </div>
      </div>
    );
  } else if (kind === "social") {
    const rawTitle = cleanText(card.title);
    const whoText = rawTitle + " " + description;
    const handleMatch = /@([A-Za-z0-9_]{1,30})/.exec(whoText);
    const handle = handleMatch ? "@" + handleMatch[1] : "";
    const headline = author || handle || rawTitle || "在" + siteName + "上查看";
    const bodyText = description || (rawTitle && rawTitle !== headline ? rawTitle : "");
    const authorIsHandle = !!author && author.toLowerCase() === handle.toLowerCase();
    const primary = author || handle || "在" + siteName + "上查看";
    const secondary = author && handle && !authorIsHandle ? handle : "";
    body = (
      <div className="lc-compact">
        <div className="lc-main">
          <div className="lc-social-head">
            <div className="lc-avatar-round">
              <SafeImage
                mediaId={card.avatarMediaId}
                className="lc-img"
                fallback={<BrandBadge brand={brand} size={28} radius={999} />}
              />
            </div>
            <div className="lc-social-who">
              <span className="lc-social-author">{primary}</span>
              {secondary ? <span className="lc-social-handle">{secondary}</span> : null}
            </div>
          </div>
          {bodyText ? <div className="lc-desc lc-clamp-4">{bodyText}</div> : null}
          <MetaRow items={stats} />
          <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
        </div>
        <Thumb card={card} brand={brand} />
      </div>
    );
  } else if (kind === "discord") {
    body = (
      <div className="lc-compact">
        <div className="lc-icon48">
          {card.imageMediaId || card.faviconMediaId ? (
            <SafeImage
              mediaId={card.imageMediaId || card.faviconMediaId}
              className="lc-img"
              fallback={<BrandBadge brand={brand} size={48} radius={10} />}
            />
          ) : (
            <BrandBadge brand={brand} size={48} radius={10} />
          )}
        </div>
        <div className="lc-main">
          <div className="lc-title">{title}</div>
          {description ? <div className="lc-desc lc-clamp-2">{description}</div> : null}
          <MetaRow items={stats} />
          <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
        </div>
      </div>
    );
  } else {
    body = (
      <div className="lc-compact">
        <div className="lc-main">
          <div className="lc-title">{title}</div>
          {description ? <div className="lc-desc lc-clamp-2">{description}</div> : null}
          <SiteRow card={card} brand={brand} siteName={siteName} domain={domain} />
        </div>
        <Thumb card={card} brand={brand} />
      </div>
    );
  }

  return (
    <button
      type="button"
      className={"link-card lc-kind-" + kind}
      style={style}
      onClick={() => openLinkUrl(card.url)}
      aria-label={"打开 " + title + (domain ? "（" + domain + "）" : "")}
      title={card.url}
    >
      {body}
    </button>
  );
}

/** 文字段里的 URL 仍然可点（抓取失败留在文字里的原链接）；不改变无 segments 的旧消息渲染。 */
const SEG_URL_RE = /(?:https?:\/\/|www\.)[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const TRAILING_PUNCT_RE = /[),.;:!?，。；：！？、）》」』】]+$/;

function renderSegmentText(text: string, renderText?: (value: string) => ReactNode): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  let key = 0;
  SEG_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SEG_URL_RE.exec(text)) !== null) {
    let raw = match[0];
    let trailing = "";
    const trail = TRAILING_PUNCT_RE.exec(raw);
    if (trail) {
      trailing = trail[0];
      raw = raw.slice(0, -trailing.length);
    }
    if (match.index > last) {
      const chunk = text.slice(last, match.index);
      parts.push(<Fragment key={key++}>{renderText ? renderText(chunk) : chunk}</Fragment>);
    }
    if (raw) {
      const href = raw.toLowerCase().startsWith("www.") ? "https://" + raw : raw;
      parts.push(
        <a
          key={key++}
          className="seg-url"
          href={href}
          title={href}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openLinkUrl(href);
          }}
        >
          {raw}
        </a>,
      );
    }
    if (trailing) parts.push(<Fragment key={key++}>{trailing}</Fragment>);
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    const rest = text.slice(last);
    parts.push(<Fragment key={key++}>{renderText ? renderText(rest) : rest}</Fragment>);
  }
  return parts.length ? parts : text;
}

/** 气泡内按顺序渲染 segments：文字段保留换行、trim 两端空白；链接段渲染为卡片。 */
export function MessageSegments({
  segments,
  renderText,
}: {
  segments: MessageSegment[];
  renderText?: (value: string) => ReactNode;
}) {
  const nodes: ReactNode[] = [];
  segments.forEach((segment, index) => {
    if (segment.type === "text") {
      const text = String(segment.text ?? "").trim();
      if (text) {
        nodes.push(
          <div className="seg-text" key={"t" + index}>
            {renderSegmentText(text, renderText)}
          </div>,
        );
      }
    } else if (segment.type === "link" && segment.card) {
      nodes.push(<LinkCardView card={segment.card} key={"l" + index} />);
    }
  });
  if (!nodes.length) return null;
  return <div className="link-segments">{nodes}</div>;
}

/** 只有含至少一张卡片的 segments 才接管渲染；否则退回 payload.text 的旧路径。 */
export function hasLinkSegments(segments: unknown): segments is MessageSegment[] {
  if (!Array.isArray(segments)) return false;
  return segments.some((segment) => {
    if (!segment || typeof segment !== "object") return false;
    const item = segment as { type?: unknown; card?: { url?: unknown } };
    return item.type === "link" && !!item.card && typeof item.card.url === "string" && /^https?:\/\//i.test(item.card.url);
  });
}
