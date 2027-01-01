import { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MessageStore, MediaRecord } from "./store.js";
import type { Duplex } from "node:stream";
import {
  PERSONA_REFERENCE_DOWNLOAD_NAME,
  PersonaQuizError,
  generatePersonaFromQuiz,
  personaQuizMeta,
  readPersonaReference,
} from "./persona-quiz.js";

export interface MediaOptions {
  tls: { key: string; cert: string };
  store: MessageStore;
  mediaDir: string;
  authorize: (request: IncomingMessage) => boolean;
  /** 装扮资源目录：/deco/* 不需要鉴权（都是随安装包发的公开美术资源）。 */
  decoDir?: string;
  /** 表情包：给手机用的两个口子（手机够不着 127.0.0.1 的 API，只能走这里）。 */
  listStickers?: () => { id: string; name: string; mediaId: string }[];
  sendSticker?: (mediaId: string, name: string) => void | Promise<void>;
  /** 人格：手机也要能读能改（同样够不着 47802）。 */
  removeCustom?: (id: string) => boolean;
  addSticker?: (name: string, mediaId: string) => unknown;
  removeSticker?: (id: string) => void;
  getPersona?: () => string;
  setPersona?: (markdown: string) => void;
  /** v1.4：翻译查询与手动翻译（手机经 47801 触发；结果另走 WS translation 帧）。 */
  translations?: (chatId?: string) => unknown[];
  translate?: (messageId: unknown, options?: { force?: boolean }) => unknown;
  /** v1.4：翻译来源连接测试（DeepSeek API）；手机设置页经 47801 调用。 */
  testTranslate?: (input: { apiKey?: unknown; baseUrl?: unknown; model?: unknown }) => Promise<unknown>;
  /** Total on-disk media budget, including orphan and temporary files. Defaults to 10 GiB. */
  mediaMaxBytes?: number;
}

export function matchesMediaToken(candidate: string, tokens: ReadonlySet<string>): boolean {
  const supplied = Buffer.from(candidate, "utf8");
  let matched = false;
  // Always compare every active device token; do not leak which device matched.
  for (const token of tokens) {
    const expected = Buffer.from(token, "utf8");
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) matched = true;
  }
  return matched;
}

/** Detect only formats whose signatures we can verify; never trust an upload Content-Type. */
export function detectMediaMime(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return "image/avif";
    return "video/mp4";
  }
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
  if (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "OggS") return "audio/ogg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  return "application/octet-stream";
}

export function sanitizeMediaName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\/\\]/g, "_").trim().slice(0, 180);
  return cleaned || "file";
}

export function readMediaMime(file: string): string {
  const fd = openSync(file, "r");
  try {
    const prefix = Buffer.alloc(32);
    const count = readSync(fd, prefix, 0, prefix.length, 0);
    return detectMediaMime(prefix.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

/** Media IDs are the lowercase SHA-256 digest of uploaded bytes. */
export function isValidMediaId(id: string): boolean {
  return /^[a-f0-9]{64}$/.test(id);
}

/** 47801：手机上传/下载媒体。会话密钥的 base64 当 Bearer token。 */
export class MediaHttpServer {
  private server: HttpsServer | null = null;
  private mediaWriteQueue: Promise<void> = Promise.resolve();
  private readonly sockets = new Set<Duplex>();
  private readonly options: MediaOptions;
  /** Buffering uploads is intentionally serialized: each accepted body may be up to 200 MiB. */
  private activeUploads = 0;
  private readonly maxConcurrentUploads = 1;

  constructor(options: MediaOptions) {
    this.options = options;
  }

  port = 0;

  async start(port: number): Promise<void> {
    const server = createHttpsServer({ ...this.options.tls, minVersion: "TLSv1.2" }, (request, response) => {
      this.handle(request, response).catch((error) => {
        if (response.destroyed || response.writableEnded) return;
        try {
          if (response.headersSent) {
            response.destroy();
            return;
          }
          const tooLarge = error instanceof RequestBodyTooLargeError;
          const malformed = error instanceof SyntaxError;
          const quotaExceeded = error instanceof MediaStorageQuotaExceededError;
          const status = tooLarge ? 413 : malformed ? 400 : quotaExceeded ? 507 : 500;
          response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          response.end(tooLarge ? "请求体过大" : malformed ? "JSON 格式无效" : quotaExceeded ? "媒体存储空间已达上限" : "服务器内部错误");
        } catch {
          // 连接已断
        }
      });
    });
    // Bound slow headers, stalled bodies and total sockets so LAN clients cannot
    // keep unbounded TLS/HTTP resources alive. A 200 MiB upload must complete
    // within two minutes; the body-size limit remains independently enforced.
    server.headersTimeout = 15_000;
    server.requestTimeout = 120_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = 32;
    // Track raw TCP sockets as well as HTTP requests. Destroying these on stop
    // also aborts stalled TLS handshakes and incomplete upload bodies.
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => {
        server.close();
        reject(error);
      });
      server.listen(port, "0.0.0.0", () => {
        const address = server.address();
        if (address && typeof address === "object") this.port = address.port;
        resolve();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Abort slow uploads, abandoned keep-alive requests and sockets still in a
    // TLS handshake. closeAllConnections alone does not cover every raw socket
    // state, so destroy the tracked transport sockets explicitly as well.
    server.closeAllConnections();
    for (const socket of this.sockets) socket.destroy();
    await closed;
    this.sockets.clear();
  }

  private currentMediaBytes(): number {
    let total = 0;
    for (const entry of readdirSync(this.options.mediaDir, { withFileTypes: true })) {
      // Count regular files, including orphaned content and interrupted-upload
      // temporaries. Never follow symlinks while enforcing a storage budget.
      if (!entry.isFile()) continue;
      total += statSync(path.join(this.options.mediaDir, entry.name)).size;
    }
    return total;
  }

  async saveMedia(bytes: Buffer, name: string, mime: string): Promise<MediaRecord> {
    // Serialize all writers (including link previews) so concurrent requests
    // cannot race the quota check and exceed the configured on-disk budget.
    const previous = this.mediaWriteQueue;
    let release!: () => void;
    this.mediaWriteQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const id = createHash("sha256").update(bytes).digest("hex");
      const file = path.join(this.options.mediaDir, id);
      if (!existsSync(file)) {
        const configured = this.options.mediaMaxBytes ?? Number(process.env.WHALE_MEDIA_MAX_BYTES ?? 10 * 1024 * 1024 * 1024);
        const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 10 * 1024 * 1024 * 1024;
        const used = this.currentMediaBytes();
        if (bytes.length > limit - used) throw new MediaStorageQuotaExceededError();
        // Publish only complete content-addressed files. A disk-full/process crash
        // must not leave a partial file under the final SHA-256 name.
        const temporary = path.join(this.options.mediaDir, "." + id + "." + randomUUID() + ".tmp");
        try {
          writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
          renameSync(temporary, file);
        } finally {
          try { unlinkSync(temporary); } catch { /* renamed or already cleaned */ }
        }
      }
      const record: MediaRecord = { id, name: sanitizeMediaName(name), mime: detectMediaMime(bytes), size: bytes.length };
      this.options.store.saveMedia(record);
      return record;
    } finally {
      release();
    }
  }

  /** 某个媒体 id 是否已经存过（校验用户上传的装饰）。 */
  has(id: string): boolean {
    if (!isValidMediaId(id)) return false;
    return existsSync(path.join(this.options.mediaDir, id));
  }

  /** 手机侧的两个表情包接口：都走同一套 Bearer 鉴权。 */
  private async handleStickerApi(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (url.pathname === "/stickers" && request.method === "GET") {
      const list = this.options.listStickers?.() ?? [];
      const body = JSON.stringify({ stickers: list });
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
      });
      response.end(body);
      return true;
    }
    if (url.pathname === "/sticker" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      const text = body.toString("utf8");
      const payload = (JSON.parse(text || "{}") ?? {}) as { mediaId?: string; name?: string };
      if (payload.mediaId) await this.options.sendSticker?.(payload.mediaId, payload.name ?? "");
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end('{"ok":true}');
      return true;
    }
    if (url.pathname === "/sticker-add" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      const payload = JSON.parse(body.toString("utf8") || "{}") as { mediaId?: string; name?: string };
      const made = this.options.addSticker?.(payload.name ?? "", payload.mediaId ?? "");
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok: !!made }));
      return true;
    }
    if (url.pathname === "/sticker" && request.method === "DELETE") {
      this.options.removeSticker?.(url.searchParams.get("id") ?? "");
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end('{"ok":true}');
      return true;
    }
    if (url.pathname === "/deco-delete" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      const payload = JSON.parse(body.toString("utf8") || "{}") as { id?: string };
      const ok = this.options.removeCustom?.(payload.id ?? "") ?? false;
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok }));
      return true;
    }
    if (url.pathname === "/persona" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ markdown: this.options.getPersona?.() ?? "" }));
      return true;
    }
    if (url.pathname === "/persona" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      const payload = JSON.parse(body.toString("utf8") || "{}") as { markdown?: string };
      this.options.setPersona?.(typeof payload.markdown === "string" ? payload.markdown : "");
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end('{"ok":true}');
      return true;
    }
    if (url.pathname === "/persona/quiz" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(personaQuizMeta()));
      return true;
    }
    if (url.pathname === "/persona/quiz" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      try {
        const payload = JSON.parse(body.toString("utf8") || "{}");
        const result = generatePersonaFromQuiz(payload);
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(result));
      } catch (error) {
        const status = error instanceof PersonaQuizError ? error.status : 400;
        response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "生成人格卡失败" }));
      }
      return true;
    }
    if (url.pathname === "/persona/template" && request.method === "GET") {
      try {
        const data = Buffer.from(readPersonaReference(), "utf8");
        response.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": 'attachment; filename="' + PERSONA_REFERENCE_DOWNLOAD_NAME + '"',
          "content-length": String(data.byteLength),
          "cache-control": "no-store",
        });
        response.end(data);
      } catch {
        response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        response.end('{"error":"人格参考模板还没生成"}');
      }
      return true;
    }
    if (url.pathname === "/translations" && request.method === "GET") {
      const chatId = (url.searchParams.get("chatId") ?? "").trim();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ translations: this.options.translations?.(chatId || undefined) ?? [] }));
      return true;
    }
    if (url.pathname === "/translate/test" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      try {
        const payload = JSON.parse(body.toString("utf8") || "{}") as {
          apiKey?: unknown;
          baseUrl?: unknown;
          model?: unknown;
        };
        const result = await this.options.testTranslate?.({
          apiKey: payload.apiKey,
          baseUrl: payload.baseUrl,
          model: payload.model,
        });
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(result ?? { ok: false, error: "翻译测试服务未就绪" }));
      } catch (error) {
        const status = Number((error as { status?: number })?.status) || 400;
        response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "DeepSeek 连接测试失败" }));
      }
      return true;
    }
    if (url.pathname === "/translate" && request.method === "POST") {
      const body = await readBody(request, 128 * 1024);
      try {
        const payload = JSON.parse(body.toString("utf8") || "{}") as { messageId?: unknown; force?: unknown };
        const result = this.options.translate?.(payload.messageId, { force: payload.force === true });
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(result ?? { ok: false, error: "翻译服务未就绪" }));
      } catch (error) {
        const status = Number((error as { status?: number })?.status) || 400;
        response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "翻译失败" }));
      }
      return true;
    }
    return false;
  }

  private serveDeco(name: string, response: ServerResponse): void {
    const dir = this.options.decoDir;
    if (!dir || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes("..")) {
      response.writeHead(404);
      response.end();
      return;
    }
    const file = path.join(dir, name);
    if (!existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404);
      response.end();
      return;
    }
    const stat = statSync(file);
    const ext = path.extname(name).toLowerCase();
    const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".json" ? "application/json; charset=utf-8" : "application/octet-stream";
    response.writeHead(200, {
      "content-type": mime,
      "content-length": String(stat.size),
      // 资源名带内容语义，可以放心长缓存
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
    });
    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/ping") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("whalechat-media");
      return;
    }
    // 装扮资源公开可读，不校验 token —— 手机重连时也要能立刻拉到
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/deco/")) {
      this.serveDeco(url.pathname.slice("/deco/".length), response);
      return;
    }
    if (
      [
        "/stickers",
        "/sticker",
        "/sticker-add",
        "/persona",
        "/persona/quiz",
        "/persona/template",
        "/translations",
        "/translate",
        "/translate/test",
        "/deco-delete",
      ].includes(url.pathname)
    ) {
      if (!this.options.authorize(request)) {
        response.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        response.end('{"error":"unauthorized"}');
        return;
      }
      if (await this.handleStickerApi(request, response, url)) return;
    }
    if (!this.options.authorize(request)) {
      response.writeHead(401);
      response.end();
      return;
    }
    if (request.method === "POST" && url.pathname === "/upload") {
      if (this.activeUploads >= this.maxConcurrentUploads) {
        response.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": "2",
        });
        response.end('{"error":"upload_busy"}');
        // Drain without buffering so a rejected request cannot hold the socket
        // open indefinitely or consume application memory.
        request.resume();
        return;
      }
      this.activeUploads += 1;
      try {
        const name = url.searchParams.get("name") ?? "file";
        const mime = url.searchParams.get("mime") ?? "application/octet-stream";
        const bytes = await readBody(request, 200 * 1024 * 1024);
        const record = await this.saveMedia(bytes, name, mime);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: record.id, size: record.size, name: record.name }));
      } finally {
        this.activeUploads -= 1;
      }
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/media/")) {
      const id = url.pathname.slice("/media/".length);
      // Media IDs are content hashes, never arbitrary filesystem path segments.
      if (!isValidMediaId(id)) {
        response.writeHead(404);
        response.end();
        return;
      }
      const record = this.options.store.getMedia(id);
      const file = path.join(this.options.mediaDir, id);
      if (!record || !existsSync(file)) {
        response.writeHead(404);
        response.end();
        return;
      }
      const stat = statSync(file);
      // Re-detect from disk so legacy database rows cannot reintroduce a
      // caller-controlled MIME type. Only verified raster images render inline.
      const mime = readMediaMime(file);
      const inline = mime === "image/png" || mime === "image/jpeg" ||
        mime === "image/gif" || mime === "image/webp" || mime === "image/avif";
      response.writeHead(200, {
        "content-type": mime,
        "content-length": String(stat.size),
        "content-disposition": contentDisposition(record.name, inline ? "inline" : "attachment"),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, no-store",
      });
      const stream = createReadStream(file);
      stream.on("error", () => response.destroy());
      response.on("close", () => stream.destroy());
      stream.pipe(response);
      return;
    }
    response.writeHead(404);
    response.end();
  }
}

export function contentDisposition(name: string, disposition: "inline" | "attachment" = "attachment"): string {
  const safeName = sanitizeMediaName(name);
  const ascii = safeName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return disposition + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(safeName);
}

export class MediaStorageQuotaExceededError extends Error {
  constructor() { super("Media storage quota exceeded"); this.name = "MediaStorageQuotaExceededError"; }
}

export class RequestBodyTooLargeError extends Error {
  constructor() {
    super("请求体过大");
    this.name = "RequestBodyTooLargeError";
  }
}

export async function readBody(request: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const declaredLength = request.headers["content-length"];
  if (typeof declaredLength === "string" && /^\d+$/.test(declaredLength) && Number(declaredLength) > limit) {
    throw new RequestBodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) throw new RequestBodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
