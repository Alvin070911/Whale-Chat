/**
 * 聊天里的网址 → 微信风链接卡片 / 原生文件、图片、视频消息。
 *
 * 设计要点：
 * - 只在主机抓取；客户端只通过 mediaId 加载本地缓存图片，不直接请求外网
 * - 网页卡片总预算约 4 秒（metadata + 缩略图 + favicon 都在这之内，超时就少图）
 * - 文件/图片/视频直链最多等 25 秒（真下载，不是只抓预览）
 * - 抓不到：已知站点发品牌兜底卡；未知站点保留原 URL 文本（8A）
 * - 直接资源转原生消息；文字-卡片-文字按顺序拆成多条消息（资源在中间时文字分开）
 */
import type {
  FilePayload,
  ImagePayload,
  LinkCardData,
  LinkCardKind,
  MessagePayload,
  RichSegment,
  TextPayload,
  VideoPayload,
} from "@whale/protocol";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import {
  cleanCardUrl,
  cleanText,
  decodeHtml,
  extractUrls,
  filenameFromDisposition,
  formatCount,
  formatDuration,
  hostOf,
  isHtmlContentType,
  isShortHost,
  kindFromContentType,
  looksLikeErrorTitle,
  mimeFromName,
  nameFromUrl,
  parseHtmlMeta,
  resourceKindOfUrl,
  siteForHost,
  siteForUrl,
  type HtmlMeta,
  type ResourceKind,
  type SiteDef,
  type UrlMatch,
} from "./link-url.js";

export interface LinkPreviewOptions {
  saveMedia: (bytes: Buffer, name: string, mime: string) => Promise<{ id: string; size: number }> | { id: string; size: number };
  fetchImpl?: typeof fetch;
  /** 仅测试/本地 fixture 用：允许抓 127.0.0.1 等内网地址 */
  allowPrivate?: boolean;
  cardDeadlineMs?: number;
  resourceTimeoutMs?: number;
  cacheTtlMs?: number;
  log?: (message: string) => void;
}

export type LinkResolution =
  | { type: "link"; card: LinkCardData }
  | { type: "resource"; payload: FilePayload | ImagePayload | VideoPayload }
  | { type: "plain" };

const PLAIN: LinkResolution = { type: "plain" };
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MAX_CONVERTED_URLS = 3;
const PAGE_MAX_BYTES = 512 * 1024;
const IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const VIDEO_MAX_BYTES = 80 * 1024 * 1024;
const FILE_MAX_BYTES = 80 * 1024 * 1024;
const COVER_MAX_BYTES = 8 * 1024 * 1024;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const FAVICON_MAX_BYTES = 512 * 1024;
const API_MAX_BYTES = 512 * 1024;
const RESOURCE_LIMIT: Record<ResourceKind, number> = { image: IMAGE_MAX_BYTES, video: VIDEO_MAX_BYTES, file: FILE_MAX_BYTES };
const RESOURCE_LABEL: Record<ResourceKind, string> = { image: "图片", video: "视频", file: "文件" };

interface Opened {
  res: Response;
  finalUrl: string;
  contentType: string;
  contentDisposition: string;
  contentLength: number;
  read: (maxBytes: number, allowTruncate: boolean) => Promise<{ body: Buffer; truncated: boolean }>;
  extend: (deadline: number) => void;
  close: () => void;
}

type PageResult = { meta: HtmlMeta } | { resource: LinkResolution };

interface CachedResolution {
  at: number;
  value: LinkResolution;
}

/** 兼容 127.0.0.0/8、10/8、172.16/12、192.168/16、100.64/10、链路本地、组播、保留地址、IPv6 内网。 */
export function isPrivateIp(address: string): boolean {
  let addr = String(address ?? "").trim().toLowerCase();
  addr = addr.replace(/^\\[|\\]$/g, "");
  const zone = addr.indexOf("%");
  if (zone >= 0) addr = addr.slice(0, zone);
  if (!addr) return true;

  if (isIP(addr) === 4) {
    const parts = addr.split(".").map((part) => Number(part));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // shared address space
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // IETF protocol assignments
    if (a === 192 && b === 88 && parts[2] === 99) return true; // deprecated 6to4 relay anycast
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && parts[2] === 100) return true; // documentation
    if (a === 203 && b === 0 && parts[2] === 113) return true; // documentation
    if (a >= 224) return true; // multicast and reserved
    return false;
  }

  if (isIP(addr) === 6) {
    // Expand enough of the address to recognize IPv4-compatible and IPv4-mapped
    // forms even when the embedded IPv4 address is written in hexadecimal.
    let normalized = addr;
    if (normalized.includes(".")) {
      const lastColon = normalized.lastIndexOf(":");
      const ipv4 = normalized.slice(lastColon + 1);
      if (isIP(ipv4) !== 4) return true;
      const octets = ipv4.split(".").map(Number);
      const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
      const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
      normalized = normalized.slice(0, lastColon + 1) + high.toString(16) + ":" + low.toString(16);
    }
    const halves = normalized.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
    const fill = halves.length > 1 ? 8 - left.length - right.length : 0;
    const words = (halves.length > 1 ? [...left, ...Array(fill).fill("0"), ...right] : left)
      .map((word) => Number.parseInt(word || "0", 16));
    if (words.length !== 8 || words.some((word) => !Number.isInteger(word) || word < 0 || word > 0xffff)) return true;

    const [a, b, c, d, e, f] = words as [number, number, number, number, number, number, number, number];
    if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) return true; // ::/96
    if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return true; // ::ffff:0:0/96
    if (a >= 0xfc00 && a <= 0xfdff) return true; // unique-local
    if (a === 0xfe80 || (a >= 0xfe80 && a <= 0xfebf)) return true; // link-local
    if (a >= 0xff00) return true; // multicast
    if (a === 0x2001 && (b <= 0x01ff || b === 0x0db8)) return true; // IETF special-purpose 2001::/23 and documentation
    if (a === 0x2002) return true; // 6to4 embeds an IPv4 address
    if (a === 0x0064 && b === 0xff9b && (c === 0 || c === 1)) return true; // NAT64 well-known/local-use
    // Only global-unicast 2000::/3 is accepted. This rejects unspecified,
    // loopback, site-local, and other special-purpose IPv6 ranges by default.
    if (a < 0x2000 || a > 0x3fff) return true;
    return false;
  }
  return true;
}

/** 返回 Node lookup 在 all 模式下要求的结果形状。 */
export function pinnedLookupResult(address: string, family: number, all: boolean): string | Array<{ address: string; family: number }> {
  return all ? [{ address, family }] : address;
}

/**
 * 默认网络传输层：先解析并验证全部 DNS 答案，再将 TCP lookup 固定到
 * 本次验证通过的地址，避免 assertSafeUrl 与 fetch 之间的 DNS rebinding。
 * 每次请求使用独立连接；重定向仍由 open() 逐跳重新验证。
 */
type ResolveAllAddresses = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

async function resolveAllAddresses(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return await lookup(hostname, { all: true, verbatim: true });
}

export async function fetchPinned(
  input: string | URL | Request,
  init: RequestInit | undefined,
  allowPrivate: boolean,
  resolveHost: ResolveAllAddresses = resolveAllAddresses,
): Promise<Response> {
  const originalRequest = input instanceof Request ? input : undefined;
  const target = new URL(originalRequest?.url ?? input.toString());
  const hostname = target.hostname.replace(/^\\[|\\]$/g, "").toLowerCase();
  let pinnedAddress: string | undefined;
  let pinnedFamily = 0;

  if (isIP(hostname)) {
    if (!allowPrivate && isPrivateIp(hostname)) throw new Error("内网/本机地址不抓取");
    pinnedAddress = hostname;
    pinnedFamily = isIP(hostname);
  } else {
    const records = await resolveHost(hostname);
    if (!records.length) throw new Error("域名解析失败");
    if (!allowPrivate && records.some((record) => isPrivateIp(record.address))) {
      throw new Error("内网/本机地址不抓取");
    }
    pinnedAddress = records[0]!.address;
    pinnedFamily = records[0]!.family;
  }

  const headers = new Headers(init?.headers ?? originalRequest?.headers);
  const requestHeaders: Record<string, string> = {};
  headers.forEach((value, key) => { requestHeaders[key] = value; });
  const requestOptions = {
    method: init?.method ?? originalRequest?.method ?? "GET",
    headers: requestHeaders,
    signal: init?.signal ?? originalRequest?.signal ?? undefined,
    agent: false as const,
    ...(isIP(hostname) ? {} : {
      lookup: ((_name: string, options: { all?: boolean }, callback: (error: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void) => {
        // Node may request all DNS results even though this lookup is pinned.
        // Honor that callback shape while returning only the already-validated address.
        const result = pinnedLookupResult(pinnedAddress!, pinnedFamily, Boolean(options.all));
        if (Array.isArray(result)) callback(null, result);
        else callback(null, result, pinnedFamily);
      }) as never,
    }),
  };

  return await new Promise<Response>((resolve, reject) => {
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = transport(target, requestOptions, (incoming) => {
      const responseHeaders = new Headers();
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
        responseHeaders.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
      }
      const status = incoming.statusCode ?? 502;
      const body = status === 204 || status === 205 || status === 304
        ? null
        : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      resolve(new Response(body, {
        status,
        statusText: incoming.statusMessage,
        headers: responseHeaders,
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stripSiteSuffix(title: string, suffix: RegExp): string {
  return title.replace(suffix, "").replace(/[_|·-]+$/g, "").trim();
}

function nowMs(): number {
  return Date.now();
}

/**
 * 把一段原文 + 每个 URL 的解析结果拼成消息序列：
 * - 网页卡片：同一气泡内 text/link 顺序段（文字-卡片-文字）
 * - 直链资源：原生 file/image/video 消息；资源前后的文字各自成一条普通消息
 * - 抓取失败/未处理的 URL：留在文字里
 */
export function buildMessageSequence(
  text: string,
  matches: UrlMatch[],
  resolved: Map<number, LinkResolution>,
): MessagePayload[] {
  const outputs: MessagePayload[] = [];
  let cursor = 0;
  let msgStart = 0;
  let textBuf = "";
  let segments: RichSegment[] = [];
  let hasCard = false;
  let afterBreak = false;

  const appendText = (raw: string) => {
    if (!raw) return;
    let piece = raw;
    if (afterBreak) {
      piece = piece.replace(/^[\s,.;:!?，。；：！？、…\-—~～"'“”‘’()（）\[\]【】<>《》]+/, "");
      afterBreak = false;
    }
    textBuf += piece;
  };

  const pushTextSegment = (raw: string) => {
    const value = raw.trim();
    if (value) segments.push({ type: "text", text: value });
  };

  const flushTextMessage = (endPos: number) => {
    const fallback = text.slice(msgStart, endPos).trim();
    if (!fallback) {
      textBuf = "";
      segments = [];
      hasCard = false;
      return;
    }
    const payload: TextPayload = { type: "text", text: fallback };
    if (hasCard && segments.length) {
      const tail = textBuf.trim();
      if (tail) pushTextSegment(tail);
      payload.segments = segments;
    }
    outputs.push(payload);
    textBuf = "";
    segments = [];
    hasCard = false;
  };

  for (const match of matches) {
    const resolution = resolved.get(match.start);
    if (!resolution) {
      appendText(text.slice(cursor, match.start) + match.raw);
      cursor = match.end;
      continue;
    }
    if (resolution.type === "link") {
      appendText(text.slice(cursor, match.start));
      if (textBuf.trim()) {
        pushTextSegment(textBuf);
        textBuf = "";
      }
      segments.push({ type: "link", card: resolution.card });
      hasCard = true;
      cursor = match.end;
      afterBreak = true;
      continue;
    }
    if (resolution.type === "resource") {
      appendText(text.slice(cursor, match.start));
      // 资源前如果有文字/卡片，先把当前文字消息收尾（fallback 到资源 URL 前）
      const beforeFallback = text.slice(msgStart, match.start).trim();
      if (beforeFallback) {
        if (hasCard) {
          const lead = textBuf.trim();
          if (lead) pushTextSegment(lead);
          segments = segments.filter((seg) => seg.type === "link" || seg.text.trim());
          if (segments.length) {
            const payload: TextPayload = { type: "text", text: beforeFallback, segments };
            outputs.push(payload);
          } else {
            outputs.push({ type: "text", text: beforeFallback });
          }
        } else {
          outputs.push({ type: "text", text: beforeFallback });
        }
      }
      outputs.push(resolution.payload);
      cursor = match.end;
      msgStart = match.end;
      textBuf = "";
      segments = [];
      hasCard = false;
      afterBreak = true;
      continue;
    }
    // plain：留在文字里
    appendText(text.slice(cursor, match.start) + match.raw);
    cursor = match.end;
  }

  appendText(text.slice(cursor));
  const trailingFallback = text.slice(msgStart).trim();
  if (trailingFallback) {
    if (hasCard) {
      const tail = textBuf.trim();
      if (tail) pushTextSegment(tail);
      if (segments.length) {
        outputs.push({ type: "text", text: trailingFallback, segments });
      } else {
        outputs.push({ type: "text", text: trailingFallback });
      }
    } else if (!/^[\s,.;:!?，。；：！？、…\-—~～"'“”‘’()（）\[\]【】<>《》]+$/.test(trailingFallback)) {
      outputs.push({ type: "text", text: trailingFallback });
    }
  }

  return outputs;
}

export class LinkPreviewer {
  private readonly fetchImpl: typeof fetch;
  private readonly allowPrivate: boolean;
  private readonly cardDeadlineMs: number;
  private readonly resourceTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly saveMedia: LinkPreviewOptions["saveMedia"];
  private readonly log: ((message: string) => void) | undefined;
  private readonly cache = new Map<string, CachedResolution>();
  private readonly inflight = new Map<string, Promise<LinkResolution>>();
  private readonly dnsCache = new Map<string, number>();

  constructor(options: LinkPreviewOptions) {
    this.saveMedia = options.saveMedia;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetchPinned(input, init, this.allowPrivate));
    this.allowPrivate = Boolean(options.allowPrivate);
    this.cardDeadlineMs = Math.max(500, options.cardDeadlineMs ?? 4000);
    this.resourceTimeoutMs = Math.max(1000, options.resourceTimeoutMs ?? 25000);
    this.cacheTtlMs = Math.max(1000, options.cacheTtlMs ?? 24 * 60 * 60 * 1000);
    this.log = options.log;
  }

  /** 入口：文字 → 一条或多条消息载荷（没有可转换 URL 时原样返回）。 */
  async enrich(text: string): Promise<MessagePayload[]> {
    const source = String(text ?? "");
    if (!source.trim()) return [{ type: "text", text: source }];
    const matches = extractUrls(source);
    if (matches.length === 0) return [{ type: "text", text: source }];
    const selected = matches.slice(0, MAX_CONVERTED_URLS);
    const results = await Promise.all(
      selected.map(async (match) => {
        try {
          return await this.resolveUrl(match.url);
        } catch (error) {
          this.log?.("链接抓取失败（" + hostOf(match.url) + "）：" + String(error).slice(0, 120));
          return PLAIN;
        }
      }),
    );
    if (results.every((r) => r.type === "plain")) return [{ type: "text", text: source }];
    const map = new Map<number, LinkResolution>();
    selected.forEach((match, index) => map.set(match.start, results[index] ?? PLAIN));
    const outputs = buildMessageSequence(source, matches, map);
    return outputs.length ? outputs : [{ type: "text", text: source }];
  }

  private async resolveUrl(url: string, depth = 0, deadline?: number): Promise<LinkResolution> {
    const key = url;
    const cached = this.cache.get(key);
    if (cached && nowMs() - cached.at < this.cacheTtlMs) return cached.value;
    if (cached) this.cache.delete(key);
    const running = this.inflight.get(key);
    if (running) return running;
    const initialDeadline = deadline ?? nowMs() + (resourceKindOfUrl(url) ? this.resourceTimeoutMs : this.cardDeadlineMs);
    const promise = this.resolveUncached(url, depth, initialDeadline)
      .then((value) => {
        if (value.type !== "plain") {
          this.cache.set(key, { at: nowMs(), value });
          if (this.cache.size > 600) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
        }
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  private async resolveUncached(url: string, depth: number, deadline: number): Promise<LinkResolution> {
    const parsed = new URL(url);
    if (depth === 0 && isShortHost(url)) {
      const finalUrl = await this.followRedirectTarget(url, Math.min(deadline, nowMs() + 2500));
      if (finalUrl && finalUrl !== parsed.toString()) {
        const nextDeadline = resourceKindOfUrl(finalUrl) ? nowMs() + this.resourceTimeoutMs : deadline;
        return this.resolveUrl(finalUrl, depth + 1, nextDeadline);
      }
    }
    const extKind = resourceKindOfUrl(url);
    if (extKind) return this.downloadResource(url, extKind, deadline);
    const site = siteForUrl(url);
    if (site) return this.resolveSite(site, url, deadline);
    return this.resolveGeneric(url, deadline);
  }

  // ---------------- 网络基础 ----------------

  private defaultHeaders(accept: string): Record<string, string> {
    return {
      "user-agent": UA,
      accept,
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    };
  }

  private async assertSafeUrl(url: URL): Promise<void> {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("不支持的协议");
    if (url.username || url.password) throw new Error("不支持带账号的 URL");
    if (this.allowPrivate) return;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".lan") ||
      host.endsWith(".home.arpa")
    ) {
      throw new Error("内网/本机地址不抓取");
    }
    if (isIP(host)) {
      if (isPrivateIp(host)) throw new Error("内网/本机地址不抓取");
      return;
    }
    let addresses: string[] | null = null;
    try {
      const found = await lookup(host, { all: true, verbatim: true });
      addresses = found.map((item) => item.address);
    } catch {
      addresses = null;
    }
    if (!addresses || addresses.length === 0) throw new Error("域名解析失败");
    for (const address of addresses) {
      if (isPrivateIp(address)) throw new Error("内网/本机地址不抓取");
    }
  }

  private async open(
    url: string,
    options: { deadline: number; headers?: Record<string, string>; accept?: string },
  ): Promise<Opened> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let deadline = options.deadline;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), Math.max(1, deadline - nowMs()));
    };
    const close = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    let current = new URL(url);
    for (let hop = 0; hop <= 4; hop += 1) {
      await this.assertSafeUrl(current);
      arm();
      let response: Response;
      try {
        response = await this.fetchImpl(current.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: { ...this.defaultHeaders(options.accept ?? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"), ...(options.headers ?? {}) },
        });
      } catch (error) {
        close();
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try { await response.body?.cancel(); } catch { /* ignore */ }
        if (!location) {
          close();
          throw new Error("重定向缺少 Location");
        }
        if (hop === 4) {
          close();
          throw new Error("重定向过多");
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          close();
          throw new Error("重定向地址非法");
        }
        close();
        current = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        close();
        throw new Error("HTTP " + response.status);
      }
      const contentType = (response.headers.get("content-type") || "").trim();
      const contentDisposition = response.headers.get("content-disposition") || "";
      const contentLength = Number(response.headers.get("content-length") || 0) || 0;
      const read = async (maxBytes: number, allowTruncate: boolean): Promise<{ body: Buffer; truncated: boolean }> => {
        if (!response.body) {
          const data = Buffer.from(await response.arrayBuffer());
          if (data.length > maxBytes && !allowTruncate) throw new Error("内容过大");
          return { body: data.length > maxBytes ? data.subarray(0, maxBytes) : data, truncated: data.length > maxBytes };
        }
        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.length === 0) continue;
            if (total + value.length > maxBytes) {
              if (allowTruncate) {
                const take = Math.max(0, maxBytes - total);
                if (take > 0) {
                  chunks.push(Buffer.from(value.subarray(0, take)));
                  total += take;
                }
                try { await reader.cancel(); } catch { /* ignore */ }
                return { body: Buffer.concat(chunks), truncated: true };
              }
              try { await reader.cancel(); } catch { /* ignore */ }
              throw new Error("内容过大");
            }
            chunks.push(Buffer.from(value));
            total += value.length;
          }
        } catch (error) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw error;
        }
        return { body: Buffer.concat(chunks), truncated: false };
      };
      return {
        res: response,
        finalUrl: current.toString(),
        contentType,
        contentDisposition,
        contentLength,
        read,
        extend: (nextDeadline: number) => {
          deadline = nextDeadline;
          arm();
        },
        close,
      };
    }
    close();
    throw new Error("重定向过多");
  }

  private async fetchJson(
    url: string,
    options: { deadline: number; headers?: Record<string, string>; maxBytes?: number },
  ): Promise<unknown | null> {
    try {
      const opened = await this.open(url, {
        deadline: options.deadline,
        headers: { ...(options.headers ?? {}), accept: "application/json,text/javascript,*/*" },
      });
      try {
        const { body } = await opened.read(options.maxBytes ?? API_MAX_BYTES, false);
        const text = body.toString("utf8").replace(/^\uFEFF/, "");
        return JSON.parse(text);
      } finally {
        opened.close();
      }
    } catch {
      return null;
    }
  }

  private async fetchPage(url: string, deadline: number): Promise<PageResult> {
    const opened = await this.open(url, { deadline });
    try {
      if (!isHtmlContentType(opened.contentType)) {
        return { resource: await this.resourceFromOpened(opened, opened.finalUrl, null, deadline) };
      }
      const { body } = await opened.read(PAGE_MAX_BYTES, true);
      const html = decodeHtml(body, opened.contentType);
      return { meta: parseHtmlMeta(html, opened.finalUrl) };
    } finally {
      opened.close();
    }
  }

  private async followRedirectTarget(url: string, deadline: number): Promise<string | null> {
    try {
      const opened = await this.open(url, { deadline, accept: "text/html,*/*" });
      try {
        try { await opened.res.body?.cancel(); } catch { /* ignore */ }
        return opened.finalUrl;
      } finally {
        opened.close();
      }
    } catch {
      return null;
    }
  }

  private async fetchImageMedia(
    candidate: string,
    deadline: number,
    options: { maxBytes: number; name: string; allowSvg?: boolean; referer?: string },
  ): Promise<string | undefined> {
    let target: URL;
    try {
      target = new URL(candidate);
    } catch {
      return undefined;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
    const iconExt = /\.(ico|svg)(?:$|[?#])/i.test(target.pathname);
    if (iconExt && !options.allowSvg) return undefined;
    try {
      const opened = await this.open(target.toString(), {
        deadline: Math.min(deadline, nowMs() + 2500),
        accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        headers: { referer: options.referer || target.origin + "/" },
      });
      try {
        const ct = opened.contentType.toLowerCase();
        const isImageCt = ct.startsWith("image/") || ct === "application/octet-stream" || ct === "";
        if (!isImageCt) return undefined;
        const { body } = await opened.read(options.maxBytes, false);
        if (body.length < 8) return undefined;
        const mime = ct.startsWith("image/") ? ct.split(";")[0]!.trim() : mimeFromName(nameFromUrl(target.toString(), "image"));
        const saved = await this.saveMedia(body, options.name, mime || "image/jpeg");
        return saved.id;
      } finally {
        opened.close();
      }
    } catch {
      return undefined;
    }
  }

  private async finalizeCard(draft: {
    url: string;
    site?: SiteDef;
    kind: LinkCardKind;
    siteName?: string;
    title?: string;
    description?: string;
    author?: string;
    duration?: string;
    stats?: string[];
    imageUrl?: string;
    avatarUrl?: string;
    faviconUrl?: string;
    allowFaviconFallback?: boolean;
    deadline: number;
  }): Promise<LinkCardData> {
    const url = cleanCardUrl(draft.url);
    let host = "";
    try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { host = ""; }
    const domain = draft.site?.displayDomain ?? host;
    const siteName = cleanText(draft.siteName || draft.site?.name || domain, 60) || domain;
    const deadline = draft.deadline;
    let pageOrigin = "";
    try {
      pageOrigin = new URL(url).origin;
    } catch {
      pageOrigin = "";
    }
    const imageReferer = pageOrigin ? pageOrigin + "/" : undefined;
    let imageMediaId: string | undefined;
    let avatarMediaId: string | undefined;
    let faviconMediaId: string | undefined;
    const tasks: Promise<void>[] = [];
    if (draft.imageUrl && deadline - nowMs() > 150) {
      tasks.push(
        this.fetchImageMedia(draft.imageUrl, deadline, { maxBytes: COVER_MAX_BYTES, name: "link-cover", referer: imageReferer })
          .then((id) => { if (id) imageMediaId = id; })
          .catch(() => undefined),
      );
    }
    if (draft.avatarUrl && deadline - nowMs() > 150) {
      tasks.push(
        this.fetchImageMedia(draft.avatarUrl, deadline, { maxBytes: AVATAR_MAX_BYTES, name: "link-avatar", allowSvg: true, referer: imageReferer })
          .then((id) => { if (id) avatarMediaId = id; })
          .catch(() => undefined),
      );
    }
    let faviconCandidate = draft.faviconUrl;
    if (!faviconCandidate && draft.allowFaviconFallback && host) {
      faviconCandidate = "https://" + host + "/favicon.ico";
    }
    if (faviconCandidate && deadline - nowMs() > 150) {
      tasks.push(
        this.fetchImageMedia(faviconCandidate, deadline, { maxBytes: FAVICON_MAX_BYTES, name: "link-favicon", allowSvg: true, referer: imageReferer })
          .then((id) => { if (id) faviconMediaId = id; })
          .catch(() => undefined),
      );
    }
    if (tasks.length) await Promise.all(tasks);
    const rawTitle = cleanText(draft.title, 160);
    const rawDescription = cleanText(draft.description, 320);
    const rawAuthor = cleanText(draft.author, 80);
    const rawDuration = cleanText(draft.duration, 16);
    const stats = (draft.stats ?? [])
      .map((item) => cleanText(item, 40))
      .filter(Boolean)
      .slice(0, 4);
    const card: LinkCardData = {
      url,
      domain,
      siteName,
      kind: draft.kind,
    };
    if (draft.site?.id) card.siteId = draft.site.id;
    if (rawTitle) card.title = rawTitle;
    if (rawDescription) card.description = rawDescription;
    if (rawAuthor) card.author = rawAuthor;
    if (rawDuration) card.duration = rawDuration;
    if (stats.length) card.stats = stats;
    if (imageMediaId) card.imageMediaId = imageMediaId;
    if (avatarMediaId) card.avatarMediaId = avatarMediaId;
    if (faviconMediaId) card.faviconMediaId = faviconMediaId;
    return card;
  }

  private async brandFallback(
    site: SiteDef,
    url: string,
    deadline: number,
    options: { kind?: LinkCardKind; title?: string; description?: string; author?: string } = {},
  ): Promise<LinkResolution> {
    const card = await this.finalizeCard({
      url,
      site,
      kind: options.kind ?? site.kind,
      title: options.title ?? site.name,
      description: options.description,
      author: options.author,
      deadline,
    });
    return { type: "link", card };
  }

  private async resourceFromOpened(
    opened: Opened,
    url: string,
    kindHint: ResourceKind | null,
    deadline: number,
  ): Promise<LinkResolution> {
    try {
      const ct = opened.contentType;
      const low = ct.toLowerCase();
      if (isHtmlContentType(ct)) return PLAIN;
      const ctKind = kindFromContentType(ct);
      const attachment = /attachment/i.test(opened.contentDisposition);
      let kind: ResourceKind | null = ctKind;
      if (!kind && kindHint) kind = kindHint;
      if (!kind && attachment) kind = "file";
      if (!kind) return PLAIN;
      if (!ctKind && !kindHint && !attachment) return PLAIN;
      const maxBytes = RESOURCE_LIMIT[kind];
      if (opened.contentLength > maxBytes) return PLAIN;
      opened.extend(nowMs() + this.resourceTimeoutMs);
      const { body } = await opened.read(maxBytes, false);
      if (!body.length) return PLAIN;
      const name =
        filenameFromDisposition(opened.contentDisposition) ||
        nameFromUrl(opened.finalUrl || url, RESOURCE_LABEL[kind]);
      const mime =
        ctKind && !/octet-stream|binary/i.test(low)
          ? low.split(";")[0]!.trim()
          : mimeFromName(name);
      const saved = await this.saveMedia(body, name, mime || "application/octet-stream");
      const size = saved.size || body.length;
      if (kind === "image") {
        const payload: ImagePayload = { type: "image", mediaId: saved.id, size, mimeType: mime || "image/jpeg" };
        return { type: "resource", payload };
      }
      if (kind === "video") {
        const payload: VideoPayload = { type: "video", mediaId: saved.id, durationMs: 0, size, mimeType: mime || "video/mp4" };
        return { type: "resource", payload };
      }
      const payload: FilePayload = { type: "file", mediaId: saved.id, name, size, mimeType: mime || "application/octet-stream" };
      return { type: "resource", payload };
    } catch (error) {
      this.log?.("资源下载失败：" + String(error).slice(0, 120));
      return PLAIN;
    }
  }

  private async downloadResource(url: string, kindHint: ResourceKind, deadline: number): Promise<LinkResolution> {
    try {
      const opened = await this.open(url, {
        deadline,
        accept: "*/*",
        headers: { referer: "https://" + hostOf(url) + "/" },
      });
      try {
        if (isHtmlContentType(opened.contentType)) return PLAIN;
        return await this.resourceFromOpened(opened, url, kindHint, deadline);
      } finally {
        opened.close();
      }
    } catch (error) {
      this.log?.("直链资源抓取失败（" + hostOf(url) + "）：" + String(error).slice(0, 120));
      return PLAIN;
    }
  }

  private async resolveGeneric(url: string, deadline: number): Promise<LinkResolution> {
    let page: PageResult;
    try {
      page = await this.fetchPage(url, deadline);
    } catch (error) {
      this.log?.("网页抓取失败（" + hostOf(url) + "）：" + String(error).slice(0, 120));
      return PLAIN;
    }
    if ("resource" in page) return page.resource;
    const meta = page.meta;
    if (!meta.title || looksLikeErrorTitle(meta.title)) return PLAIN;
    const finalSite = siteForUrl(meta.finalUrl);
    const card = await this.finalizeCard({
      url: meta.finalUrl,
      site: finalSite,
      kind: "web",
      siteName: finalSite?.name || meta.siteName || meta.domain,
      title: meta.title,
      description: meta.description,
      imageUrl: meta.imageUrl,
      faviconUrl: meta.iconUrl,
      allowFaviconFallback: !meta.iconUrl,
      deadline,
    });
    return { type: "link", card };
  }

  private async resolveSite(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    switch (site.id) {
      case "bilibili":
        return this.resolveBilibili(site, url, deadline);
      case "github":
        return this.resolveGithub(site, url, deadline);
      case "netease":
        return this.resolveNetease(site, url, deadline);
      case "youtube":
        return this.resolveYoutube(site, url, deadline);
      case "x":
        return this.resolveX(site, url, deadline);
      case "discord":
        return this.resolveDiscord(site, url, deadline);
      case "chatgpt":
      case "claude":
      case "grok":
      case "gemini":
      case "workbuddy":
        return this.resolveAiSite(site, url, deadline);
      default:
        return this.resolveGeneric(url, deadline);
    }
  }

  private bilibiliVideoId(url: string): { bvid?: string; aid?: string } {
    try {
      const parsed = new URL(url);
      const bvid = /\/video\/(BV[0-9A-Za-z]+)/i.exec(parsed.pathname)?.[1];
      const aid = /\/video\/av(\d+)/i.exec(parsed.pathname)?.[1];
      return { bvid: bvid ? "BV" + bvid.slice(2) : undefined, aid };
    } catch {
      return {};
    }
  }

  private async resolveBilibili(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const { bvid, aid } = this.bilibiliVideoId(url);
    if (bvid || aid) {
      const apiUrl =
        "https://api.bilibili.com/x/web-interface/view?" +
        (bvid ? "bvid=" + encodeURIComponent(bvid) : "aid=" + encodeURIComponent(aid!));
      const data = asRecord(
        await this.fetchJson(apiUrl, {
          deadline: Math.min(deadline, nowMs() + 2500),
          headers: { referer: "https://www.bilibili.com/" },
        }),
      );
      const info = asRecord(data.data);
      if (data.code === 0 && (asString(info.title) || asString(info.bvid))) {
        const title = cleanText(info.title, 160);
        const owner = asRecord(info.owner);
        const stat = asRecord(info.stat);
        const realBvid = bvid || asString(info.bvid);
        const canonical = realBvid ? "https://www.bilibili.com/video/" + realBvid : url;
        let cover = asString(info.pic);
        if (cover.startsWith("//")) cover = "https:" + cover;
        if (cover.startsWith("http://")) cover = "https://" + cover.slice(7);
        const stats: string[] = [];
        const view = asNumber(stat.view);
        if (view !== undefined) stats.push("▶ " + formatCount(view));
        const danmaku = asNumber(stat.danmaku);
        if (danmaku !== undefined) stats.push("弹幕 " + formatCount(danmaku));
        const card = await this.finalizeCard({
          url: canonical,
          site,
          kind: "video",
          title,
          description: asString(info.desc),
          author: asString(owner.name),
          duration: formatDuration(info.duration),
          stats,
          imageUrl: cover || undefined,
          faviconUrl: "https://www.bilibili.com/favicon.ico",
          deadline,
        });
        return { type: "link", card };
      }
    }
    try {
      const page = await this.fetchPage(url, deadline);
      if ("resource" in page) return page.resource;
      const meta = page.meta;
      if (meta.title && !looksLikeErrorTitle(meta.title)) {
        const title =
          meta.title
            .replace(/_(?:哔哩哔哩|bilibili)(?:_bilibili)?$/i, "")
            .replace(/_哔哩哔哩.*$/i, "")
            .trim() || meta.title;
        const authorFromDesc = /视频作者\s*([^,，]+)/.exec(meta.description ?? "")?.[1]?.trim();
        const stats: string[] = [];
        const play = /播放量\s*([0-9.]+\s*[万亿]?)/.exec(meta.description ?? "")?.[1]?.replace(/\s+/g, "");
        if (play) stats.push("▶ " + play);
        const danmaku = /弹幕量\s*([0-9.]+\s*[万亿]?)/.exec(meta.description ?? "")?.[1]?.replace(/\s+/g, "");
        if (danmaku) stats.push("弹幕 " + danmaku);
        const card = await this.finalizeCard({
          url: meta.finalUrl,
          site,
          kind: bvid || aid || /\/video\//.test(url) ? "video" : "web",
          title,
          description: meta.description,
          author: authorFromDesc,
          stats,
          imageUrl: meta.imageUrl,
          faviconUrl: meta.iconUrl,
          allowFaviconFallback: !meta.iconUrl,
          deadline,
        });
        return { type: "link", card };
      }
    } catch {
      // 落到品牌兜底
    }
    const isVideo = Boolean(bvid || aid || /\/video\//.test(url));
    return this.brandFallback(site, url, deadline, {
      kind: isVideo ? "video" : "web",
      title: isVideo ? "哔哩哔哩视频" : "哔哩哔哩",
      description: bvid ? "视频 " + bvid : isVideo ? "在哔哩哔哩查看" : "在哔哩哔哩查看",
    });
  }

  private githubRepoPath(url: string): { owner: string; repo: string } | null {
    try {
      const parsed = new URL(url);
      if (!/(^|\.)github\.com$/i.test(parsed.hostname)) return null;
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length !== 2) return null;
      const owner = decodeURIComponent(parts[0]!);
      let repo = decodeURIComponent(parts[1]!);
      if (repo.endsWith(".git")) repo = repo.slice(0, -4);
      if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
      const reserved = new Set([
        "settings", "login", "signup", "join", "explore", "marketplace", "notifications", "new", "organizations",
        "sponsors", "issues", "pulls", "search", "topics", "trending", "collections", "events", "apps", "features",
        "enterprise", "pricing", "security", "about", "contact", "site", "blog", "readme", "team", "solutions",
        "resources", "github-copilot", "codespaces", "mobile", "customer-stories", "nonprofit", "education",
      ]);
      if (reserved.has(owner.toLowerCase()) || reserved.has(repo.toLowerCase())) return null;
      return { owner, repo };
    } catch {
      return null;
    }
  }

  private async resolveGithub(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const repo = this.githubRepoPath(url);
    if (repo) {
      const api =
        "https://api.github.com/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.repo);
      const data = asRecord(
        await this.fetchJson(api, {
          deadline: Math.min(deadline, nowMs() + 2500),
          headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
        }),
      );
      if (asString(data.full_name)) {
        const owner = asRecord(data.owner);
        const stats: string[] = [];
        const stars = asNumber(data.stargazers_count);
        if (stars !== undefined) stats.push("★ " + formatCount(stars));
        const forks = asNumber(data.forks_count);
        if (forks !== undefined) stats.push("Fork " + formatCount(forks));
        const language = asString(data.language);
        if (language) stats.push(language);
        const card = await this.finalizeCard({
          url: asString(data.html_url) || url,
          site,
          kind: "repo",
          title: asString(data.full_name),
          description: asString(data.description),
          author: asString(owner.login),
          stats,
          avatarUrl: asString(owner.avatar_url) || undefined,
          faviconUrl: "https://github.com/favicon.ico",
          deadline,
        });
        return { type: "link", card };
      }
    }
    try {
      const page = await this.fetchPage(url, deadline);
      if ("resource" in page) return page.resource;
      const meta = page.meta;
      if (meta.title && !looksLikeErrorTitle(meta.title)) {
        const repoTitle = repo ? repo.owner + "/" + repo.repo : "";
        const title = repoTitle || stripSiteSuffix(meta.title, /\s*[·-]\s*GitHub$/i) || meta.title;
        const card = await this.finalizeCard({
          url: meta.finalUrl,
          site,
          kind: repo ? "repo" : "web",
          title,
          description: meta.description,
          author: repo?.owner,
          faviconUrl: meta.iconUrl,
          allowFaviconFallback: !meta.iconUrl,
          deadline,
        });
        return { type: "link", card };
      }
    } catch {
      // 落到品牌兜底
    }
    if (repo) {
      return this.brandFallback(site, url, deadline, {
        kind: "repo",
        title: repo.owner + "/" + repo.repo,
        author: repo.owner,
        description: "GitHub 仓库",
      });
    }
    return this.brandFallback(site, url, deadline, { kind: "web", title: "GitHub", description: "在 GitHub 上查看" });
  }

  private neteaseCanonical(url: string): string {
    try {
      const parsed = new URL(url);
      const hash = parsed.hash.replace(/^#\/?/, "");
      if (hash.startsWith("song?")) {
        const id = new URLSearchParams(hash.slice(5)).get("id");
        if (id) return "https://music.163.com/song?id=" + encodeURIComponent(id);
      }
      if (hash.startsWith("playlist?")) {
        const id = new URLSearchParams(hash.slice(9)).get("id");
        if (id) return "https://music.163.com/playlist?id=" + encodeURIComponent(id);
      }
      if (parsed.hostname === "y.music.163.com" || parsed.pathname.startsWith("/m/")) {
        const id = parsed.searchParams.get("id");
        if (id && /\/song/.test(parsed.pathname)) return "https://music.163.com/song?id=" + encodeURIComponent(id);
        if (id && /\/playlist/.test(parsed.pathname)) return "https://music.163.com/playlist?id=" + encodeURIComponent(id);
      }
      return parsed.toString();
    } catch {
      return url;
    }
  }

  private async resolveNetease(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const target = this.neteaseCanonical(url);
    try {
      const page = await this.fetchPage(target, deadline);
      if ("resource" in page) return page.resource;
      const meta = page.meta;
      if (meta.title && !looksLikeErrorTitle(meta.title)) {
        const title = cleanText(meta.title.replace(/\s*-\s*网易云音乐$/i, ""), 160) || meta.title;
        let author = /由\s*(.+?)\s*演唱/.exec(meta.description ?? "")?.[1]?.trim();
        if (!author) author = /创建者[:：]?\s*([^，,。]+)/.exec(meta.description ?? "")?.[1]?.trim();
        if (!author) {
          const parts = meta.title.split(/\s+-\s+/);
          if (parts.length >= 3 && /单曲|专辑/.test(meta.title)) author = parts[1]?.trim();
        }
        const card = await this.finalizeCard({
          url: target,
          site,
          kind: "music",
          title,
          description: meta.description,
          author,
          imageUrl: meta.imageUrl,
          faviconUrl: meta.iconUrl || "https://music.163.com/favicon.ico",
          allowFaviconFallback: !meta.iconUrl,
          deadline,
        });
        return { type: "link", card };
      }
    } catch {
      // 落到品牌兜底
    }
    return this.brandFallback(site, target, deadline, {
      kind: "music",
      title: "网易云音乐",
      description: "在网易云音乐查看",
    });
  }

  private youtubeVideoId(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host === "youtu.be" || host.endsWith(".youtu.be")) {
        return parsed.pathname.split("/").filter(Boolean)[0] || undefined;
      }
      if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(host)) return undefined;
      const v = parsed.searchParams.get("v");
      if (v) return v;
      const match = /\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{6,})/.exec(parsed.pathname);
      return match?.[1];
    } catch {
      return undefined;
    }
  }

  private async resolveYoutube(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const id = this.youtubeVideoId(url);
    if (!id) {
      try {
        const page = await this.fetchPage(url, deadline);
        if ("resource" in page) return page.resource;
        const meta = page.meta;
        if (meta.title && !looksLikeErrorTitle(meta.title)) {
          const card = await this.finalizeCard({
            url: meta.finalUrl,
            site,
            kind: "web",
            title: stripSiteSuffix(meta.title, /\s*-\s*YouTube$/i) || meta.title,
            description: meta.description,
            imageUrl: meta.imageUrl,
            faviconUrl: meta.iconUrl,
            allowFaviconFallback: !meta.iconUrl,
            deadline,
          });
          return { type: "link", card };
        }
      } catch {
        // 落到品牌兜底
      }
      return this.brandFallback(site, url, deadline, { kind: "web", title: "YouTube", description: "在 YouTube 上查看" });
    }
    const watchUrl = "https://www.youtube.com/watch?v=" + id;
    let info = asRecord(
      await this.fetchJson("https://www.youtube.com/oembed?url=" + encodeURIComponent(watchUrl) + "&format=json", {
        deadline: Math.min(deadline, nowMs() + 800),
      }),
    );
    if (!asString(info.title)) {
      // 直连 YouTube 被墙/被限时用 noembed 的公开 oEmbed 兜底
      const fallback = asRecord(
        await this.fetchJson("https://noembed.com/embed?url=" + encodeURIComponent(watchUrl), {
          deadline: Math.min(deadline, nowMs() + 2800),
        }),
      );
      if (asString(fallback.title)) {
        info = fallback;
        this.log?.("YouTube 直连失败，使用 noembed 兜底");
      }
    }
    if (asString(info.title)) {
      const thumb = asString(info.thumbnail_url) || "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg";
      const card = await this.finalizeCard({
        url: watchUrl,
        site,
        kind: "video",
        title: asString(info.title),
        author: asString(info.author_name),
        imageUrl: thumb,
        deadline,
      });
      return { type: "link", card };
    }
    return this.brandFallback(site, watchUrl, deadline, {
      kind: "video",
      title: "YouTube 视频",
      description: "在 YouTube 上观看",
    });
  }

  private xStatus(url: string): { handle?: string; id?: string } {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (!/(^|\.)(x\.com|twitter\.com)$/i.test(host)) return {};
      const parts = parsed.pathname.split("/").filter(Boolean);
      const index = parts.findIndex((part) => part === "status" || part === "statuses");
      if (index < 0 || !parts[index + 1]) return { handle: parts[0] };
      return { handle: parts[0], id: parts[index + 1] };
    } catch {
      return {};
    }
  }

  private async resolveX(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const { handle, id } = this.xStatus(url);
    if (!handle || !id) {
      return this.brandFallback(site, url, deadline, {
        kind: "social",
        title: "X 上的帖子",
        author: handle ? "@" + handle : undefined,
        description: "在 X 上查看",
      });
    }
    const canonical = "https://x.com/" + encodeURIComponent(handle) + "/status/" + encodeURIComponent(id);
    const oembed = asRecord(
      await this.fetchJson("https://publish.twitter.com/oembed?url=" + encodeURIComponent(canonical) + "&omit_script=1", {
        deadline: Math.min(deadline, nowMs() + 600),
      }),
    );
    if (asString(oembed.author_name)) {
      const html = asString(oembed.html);
      const inner = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1] ?? html;
      const text = cleanText(inner, 400);
      if (text) {
        let username = handle;
        const fromUrl = /(?:twitter\.com|x\.com)\/([A-Za-z0-9_]+)/i.exec(asString(oembed.author_url));
        if (fromUrl?.[1]) username = fromUrl[1]!;
        const card = await this.finalizeCard({
          url: canonical,
          site,
          kind: "social",
          title: asString(oembed.author_name),
          author: "@" + username,
          description: text,
          deadline,
        });
        return { type: "link", card };
      }
    }
    const fx = asRecord(
      await this.fetchJson("https://api.fxtwitter.com/" + encodeURIComponent(handle) + "/status/" + encodeURIComponent(id), {
        deadline,
      }),
    );
    const tweet = asRecord(fx.tweet);
    if (asString(tweet.text) || asString(tweet.url)) {
      this.log?.("X 直连失败，使用 fxtwitter 兜底");
      const author = asRecord(tweet.author);
      const stats: string[] = [];
      const likes = asNumber(tweet.likes);
      if (likes !== undefined) stats.push("♥ " + formatCount(likes));
      const retweets = asNumber(tweet.retweets);
      if (retweets !== undefined) stats.push("🔁 " + formatCount(retweets));
      const media = asRecord(tweet.media);
      const photos = Array.isArray(media.photos) ? media.photos : [];
      const firstPhoto = asRecord(photos[0]);
      const card = await this.finalizeCard({
        url: asString(tweet.url) || canonical,
        site,
        kind: "social",
        title: asString(author.name) || handle,
        author: asString(author.screen_name) ? "@" + asString(author.screen_name) : "@" + handle,
        description: asString(tweet.text),
        stats,
        imageUrl: asString(firstPhoto.url) || undefined,
        avatarUrl: asString(author.avatar_url) || undefined,
        deadline,
      });
      return { type: "link", card };
    }
    return this.brandFallback(site, canonical, deadline, {
      kind: "social",
      title: "X 上的帖子",
      author: "@" + handle,
      description: "在 X 上查看这条帖子",
    });
  }

  private discordInvite(url: string): { code?: string } {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (host === "discord.gg" && parts[0]) return { code: parts[0] };
      if (/(^|\.)discord(?:app)?\.com$/i.test(host)) {
        const index = parts.indexOf("invite");
        if (index >= 0 && parts[index + 1]) return { code: parts[index + 1] };
      }
      return {};
    } catch {
      return {};
    }
  }

  private async resolveDiscord(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    const { code } = this.discordInvite(url);
    if (code) {
      const data = asRecord(
        await this.fetchJson(
          "https://discord.com/api/v10/invites/" + encodeURIComponent(code) + "?with_counts=true&with_expiration=true",
          { deadline: Math.min(deadline, nowMs() + 1800), headers: { accept: "application/json" } },
        ),
      );
      const guild = asRecord(data.guild);
      const channel = asRecord(data.channel);
      if (asString(guild.name) || asString(data.code)) {
        const title = asString(guild.name) || asString(channel.name) || "Discord 邀请";
        const icon = asString(guild.icon);
        let imageUrl = "";
        if (icon && asString(guild.id)) {
          imageUrl = "https://cdn.discordapp.com/icons/" + asString(guild.id) + "/" + icon + ".png?size=160";
        }
        const stats: string[] = [];
        const members = asNumber(data.approximate_member_count);
        if (members !== undefined) stats.push("成员 " + formatCount(members));
        const online = asNumber(data.approximate_presence_count);
        if (online !== undefined) stats.push("在线 " + formatCount(online));
        const card = await this.finalizeCard({
          url,
          site,
          kind: "discord",
          title,
          description: asString(guild.description) || "Discord 服务器邀请",
          stats,
          imageUrl: imageUrl || undefined,
          deadline,
        });
        return { type: "link", card };
      }
    }
    try {
      const page = await this.fetchPage(url, Math.min(deadline, nowMs() + 1500));
      if ("resource" in page) return page.resource;
      const meta = page.meta;
      if (meta.title && !looksLikeErrorTitle(meta.title)) {
        const card = await this.finalizeCard({
          url: meta.finalUrl,
          site,
          kind: code ? "discord" : "web",
          title: stripSiteSuffix(meta.title, /\s*[·|]\s*Discord$/i) || meta.title,
          description: meta.description,
          imageUrl: meta.imageUrl,
          faviconUrl: meta.iconUrl,
          allowFaviconFallback: !meta.iconUrl,
          deadline,
        });
        return { type: "link", card };
      }
    } catch {
      // 落到品牌兜底
    }
    if (code) {
      return this.brandFallback(site, url, deadline, {
        kind: "discord",
        title: "Discord 邀请",
        description: "加入 Discord 服务器",
      });
    }
    return this.brandFallback(site, url, deadline, { kind: "web", title: "Discord", description: "在 Discord 上查看" });
  }

  private async resolveAiSite(site: SiteDef, url: string, deadline: number): Promise<LinkResolution> {
    try {
      const page = await this.fetchPage(url, Math.min(deadline, nowMs() + 2200));
      if ("resource" in page) return page.resource;
      const meta = page.meta;
      const pageTitle = meta.title ?? "";
      if (pageTitle && !looksLikeErrorTitle(pageTitle)) {
        const title = pageTitle === site.name && !meta.description && !meta.imageUrl ? "" : pageTitle;
        if (title) {
          const card = await this.finalizeCard({
            url: meta.finalUrl,
            site,
            kind: "ai",
            title,
            description: meta.description,
            imageUrl: meta.imageUrl,
            faviconUrl: meta.iconUrl,
            allowFaviconFallback: false,
            deadline,
          });
          return { type: "link", card };
        }
      }
    } catch {
      // 落到品牌兜底
    }
    return this.brandFallback(site, url, deadline, {
      kind: "ai",
      title: site.name,
      description: "在 " + site.name + " 上查看",
    });
  }
}
