import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { MessagePayload, WhaleMessage, messageToJson } from "@whale/protocol";
import { HostService, TranslationError, conversationFieldsFrom } from "./host.js";
import { CalendarError } from "./calendar.js";
import { BackupError, type BackupCreateInput } from "./backup-service.js";
import { contentDisposition, isValidMediaId, readBody, readMediaMime } from "./media-server.js";
import {
  PERSONA_REFERENCE_DOWNLOAD_NAME,
  PersonaQuizError,
  generatePersonaFromQuiz,
  personaQuizMeta,
  readPersonaReference,
} from "./persona-quiz.js";

/** 本地日期（YYYY-MM-DD）：日记按天存，用本机时区算。 */
function localDate(offsetDays = 0): string {
  const now = new Date();
  now.setDate(now.getDate() + offsetDays);
  const pad = (value: number) => String(value).padStart(2, "0");
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

/** 47802：只给本机 UI / DSH 插件用的 HTTP API，只绑 127.0.0.1。 */
export class LocalApiServer {
  private server: Server | null = null;
  private readonly clients = new Set<ServerResponse>();
  /** DSH 插件单独一条流，和界面那条分开。 */
  private readonly pluginClients = new Set<ServerResponse>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly host: HostService) {}

  get port(): number {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : 0;
  }

  async start(port: number): Promise<void> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        // A peer may abort an upload while readBody is consuming the stream.
        // Never write to a destroyed/already-finished response.
        if (response.destroyed || response.writableEnded) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const tooLarge = error && typeof error === "object" && "name" in error &&
          (error as { name?: string }).name === "RequestBodyTooLargeError";
        const malformed = error instanceof SyntaxError;
        this.json(response, tooLarge ? 413 : malformed ? 400 : 500, {
          error: tooLarge ? "请求体过大" : malformed ? "JSON 格式无效" : "服务器内部错误",
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => {
        server.close();
        reject(error);
      });
      server.listen(port, "127.0.0.1", () => resolve());
    });
    // requestTimeout bounds request-body reception, not the lifetime of an SSE
    // response. Keep SSE streams alive while preventing stalled/slow request bodies.
    server.headersTimeout = 15_000;
    server.requestTimeout = 120_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = 64;
    this.server = server;
    this.host.on("event", this.onHostEvent);
    this.heartbeat = setInterval(() => {
      // 界面和 DSH 插件两条流都要 ping：只 ping 一条的话，另一条会被中间层当空闲断掉
      for (const group of [this.clients, this.pluginClients]) {
        for (const client of group) {
          try {
            client.write(": ping\n\n");
          } catch {
            group.delete(client);
          }
        }
      }
    }, 20000);
    this.heartbeat.unref?.();
  }

  async stop(): Promise<void> {
    this.host.off("event", this.onHostEvent);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // 已断开
      }
    }
    this.clients.clear();
    for (const client of this.pluginClients) {
      try {
        client.end();
      } catch {
        // 已断开
      }
    }
    this.pluginClients.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // A slow or abandoned request body must not hold HostService disposal forever.
    server.closeAllConnections();
    await closed;
  }

  private onHostEvent = (event: { type: string; data?: unknown }): void => {
    const payload = "data: " + JSON.stringify(event) + "\n\n";
    // 翻译任务只发给 DSH 插件，UI 不需要（也不该看到任务原文）
    if (event.type === "translate") {
      for (const client of this.pluginClients) {
        try {
          client.write(payload);
        } catch {
          this.pluginClients.delete(client);
        }
      }
      return;
    }
    for (const client of this.clients) {
      try {
        client.write(payload);
      } catch {
        this.clients.delete(client);
      }
    }
    if (this.clients.size === 0 && this.host.uiOnline) this.host.setUiOnline(false);
    // 新消息 / 会话设置改动 / 日历聊天批次（只给插件，UI 不需要）也推给 DSH 插件，插件不用轮询
    if (event.type === "message" || event.type === "conversations" || event.type === "calendar-chat") {
      for (const client of this.pluginClients) {
        try {
          client.write(payload);
        } catch {
          this.pluginClients.delete(client);
        }
      }
    }
  };

  private json(response: ServerResponse, status: number, body: unknown): void {
    if (response.destroyed || response.writableEnded) return;
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    response.end(text);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = url.pathname;

    // 本地 API 的所有数据接口都必须带令牌。只公开内容寻址的媒体文件和内置装扮静态资源，
    // 因为它们会被 <img> 直接加载，无法附加自定义请求头。
    const publicAsset =
      (request.method === "GET" || request.method === "HEAD") &&
      (route.startsWith("/media/") || route.startsWith("/deco/"));
    // 浏览器原生 EventSource 不支持自定义请求头；仅允许这两个 SSE 路由从查询参数接收令牌。
    // 其他路由即使带 ?token= 也不会绕过 x-whale-token 校验。
    let authHeaders = request.headers as Record<string, string | string[] | undefined>;
    if (
      request.method === "GET" &&
      (route === "/events" || route === "/plugin/events") &&
      !authHeaders["x-whale-token"]
    ) {
      const streamToken = url.searchParams.get("token");
      if (streamToken) authHeaders = { ...authHeaders, "x-whale-token": streamToken };
    }
    if (request.method !== "OPTIONS" && !publicAsset) {
      if (!this.host.checkToken(authHeaders)) {
        this.json(response, 401, { error: "缺少或错误的 x-whale-token" });
        return;
      }
    }

    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type,authorization,x-whale-token",
      });
      response.end();
      return;
    }

    if (request.method === "POST" && route === "/security/api-token/rotate") {
      try {
        const token = this.host.rotateApiToken();
        this.json(response, 200, { ok: true, token });
      } catch {
        this.json(response, 500, { error: "无法安全轮换本地 API 令牌" });
      }
      return;
    }

    if (request.method === "GET" && (route === "/" || route === "/health")) {
      this.json(response, 200, this.host.health());
      return;
    }

    if (request.method === "GET" && route === "/state") {
      this.json(response, 200, this.host.snapshot());
      return;
    }

    // ---- 完整备份 / 恢复（单文件 .whalebackup；仅本机 UI 使用，需 x-whale-token） ----
    if (request.method === "GET" && route === "/backup/status") {
      try {
        this.json(response, 200, this.host.backup.status());
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/create") {
      try {
        const body = await this.body(request);
        const input: BackupCreateInput = {};
        if (typeof body.password === "string") input.password = body.password;
        if (typeof body.includeDeviceIdentity === "boolean") input.includeDeviceIdentity = body.includeDeviceIdentity;
        if (typeof body.includeApiKeys === "boolean") input.includeApiKeys = body.includeApiKeys;
        this.json(response, 200, await this.host.backup.create(input));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/inspect") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.backup.inspect(body.file));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/prepare") {
      try {
        const body = await this.body(request);
        this.json(response, 200, await this.host.backup.prepare(body.file, body.password));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/confirm") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.backup.confirm(body.stagingId));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/cancel") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.backup.cancel(body.stagingId));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    if (request.method === "POST" && route === "/backup/discard") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.backup.discard(body.file));
      } catch (error) {
        this.backupError(response, error);
      }
      return;
    }

    // ---- 给 DSH 插件用的接口：47802 就是「插件端口」 ----

    if (request.method === "POST" && route === "/plugin/hello") {
      const body = await this.body(request);
      const name = typeof body.name === "string" ? body.name : "dsh-whale-chat";
      this.host.attachPlugin(name);
      this.json(response, 200, {
        ok: true,
        app: "鲸聊",
        protocol: 1,
        ai: (this.host.prefs.ai as Record<string, unknown>) ?? {},
        capabilities: { text: true, voice: true, image: true, files: true },
      });
      return;
    }

    // 长任务进度（翻唱这种要几分钟的）：插件上报，界面在输入框上面显示进度条
    if (request.method === "POST" && route === "/task") {
      const body = await this.body(request);
      const id = typeof body.id === "string" ? body.id.slice(0, 80) : "";
      const chatId = typeof body.chatId === "string" ? body.chatId.slice(0, 80) : "";
      if (!id || !chatId) {
        this.json(response, 400, { error: "id 和 chatId 必填" });
        return;
      }
      // 临时任务（AI 正在想 / 配音）做完后可以立刻收掉，不用等 8 秒
      if (body.removed === true) {
        const removed = this.host.removeTask(id);
        this.json(response, 200, { ok: true, removed: removed ? id : null });
        return;
      }
      const status =
        body.status === "done" || body.status === "failed" ? (body.status as "done" | "failed") : "running";
      const task = this.host.setTask({
        id,
        chatId,
        kind: typeof body.kind === "string" ? body.kind : undefined,
        stage: typeof body.stage === "string" ? body.stage : undefined,
        label: typeof body.label === "string" ? body.label : undefined,
        percent: typeof body.percent === "number" ? body.percent : undefined,
        status,
        note: typeof body.note === "string" ? body.note : undefined,
        startedAt: typeof body.startedAt === "number" ? body.startedAt : undefined,
      });
      this.json(response, 200, { ok: true, task });
      return;
    }

    if (request.method === "GET" && route === "/plugin/events") {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      response.write("retry: 1000\n\n");
      response.write(
        "data: " + JSON.stringify({ type: "ready", ai: (this.host.prefs.ai as Record<string, unknown>) ?? {} }) + "\n\n",
      );
      this.pluginClients.add(response);
      this.host.attachPlugin("dsh-whale-chat");
      response.on("close", () => {
        this.pluginClients.delete(response);
        this.host.detachPlugin();
      });
      return;
    }

    if (request.method === "GET" && route === "/events") {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      response.write("retry: 1000\n\n");
      this.clients.add(response);
      // UI 上线：让 host 刷出离线期间攒下的 calendar-due 批次，并立刻跑一次到点检查
      this.host.setUiOnline(true);
      response.on("close", () => {
        this.clients.delete(response);
        // 最后一个 UI 断开才算离线；插件 /plugin/events 不参与 uiOnline
        this.host.setUiOnline(this.clients.size > 0);
      });
      return;
    }

    if (route === "/conversations") {
      if (request.method === "GET") {
        this.json(response, 200, { conversations: this.host.sortedConversations() });
        return;
      }
      if (request.method === "POST") {
        const body = await this.body(request);
        const info = await this.host.createConversation(
          String(body.title ?? ""),
          String(body.role ?? ""),
          conversationFieldsFrom(body),
        );
        this.json(response, 200, { conversation: info });
        return;
      }
      if (request.method === "PATCH") {
        const body = await this.body(request);
        const id = String(body.id ?? "");
        const updated = this.host.updateConversation(id, {
          title: typeof body.title === "string" ? body.title : undefined,
          role: typeof body.role === "string" ? body.role : undefined,
          members: Array.isArray(body.members) ? body.members.filter((item) => typeof item === "string") : undefined,
          announce: typeof body.announce === "string" ? body.announce : undefined,
          behavior:
            body.behavior && typeof body.behavior === "object" && !Array.isArray(body.behavior)
              ? (body.behavior as Record<string, number>)
              : undefined,
          voice:
            body.voice && typeof body.voice === "object" && !Array.isArray(body.voice)
              ? (body.voice as Record<string, unknown>)
              : undefined,
          ...conversationFieldsFrom(body),
        });
        if (!updated) {
          this.json(response, 404, { error: "会话不存在" });
          return;
        }
        this.json(response, 200, { conversation: updated });
        return;
      }
      if (request.method === "DELETE") {
        const id = url.searchParams.get("id") ?? "";
        await this.host.deleteConversation(id);
        this.json(response, 200, { ok: true });
        return;
      }
    }

    // ---- 导入聊天记录（吃 /export 出来的 JSON） ----
    if (request.method === "POST" && route === "/import") {
      try {
        const raw = (await readBody(request, 100 * 1024 * 1024)).toString("utf8");
        const payload = JSON.parse(raw) as Record<string, unknown>;
        this.json(response, 200, { ok: true, ...this.host.importChats(payload) });
      } catch (error) {
        this.json(response, 400, { error: "导入失败，请检查 JSON 格式和文件内容" });
      }
      return;
    }

    // ---- 导出聊天记录 ----
    if (request.method === "GET" && route === "/export") {
      const format = url.searchParams.get("format") === "html" ? "html" : "json";
      const chatId = url.searchParams.get("chatId") ?? "";
      const data = this.host.exportChats(chatId || null, format);
      response.writeHead(200, {
        "content-type": format === "html" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition":
          'attachment; filename="whalechat-' + (chatId || "all") + "-" + new Date().toISOString().slice(0, 10) + "." + format + '"',
        "access-control-allow-origin": "*",
      });
      response.end(format === "html" ? Buffer.from(data as string, "utf8") : Buffer.from(JSON.stringify(data, null, 2), "utf8"));
      return;
    }

    // ---- 表情包 ----
    if (route === "/stickers") {
      if (request.method === "GET") {
        this.json(response, 200, { stickers: this.host.stickers() });
        return;
      }
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
        const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!mediaId || !name) {
          this.json(response, 400, { error: "需要 name 和 mediaId" });
          return;
        }
        this.json(response, 200, { ok: true, sticker: this.host.addSticker(name, mediaId) });
        return;
      }
      if (request.method === "DELETE") {
        const id = url.searchParams.get("id") ?? "";
        this.json(response, 200, { ok: this.host.removeSticker(id) });
        return;
      }
    }

    // ---- 日记（两个人各写各的；插件和桌面都能写） ----
    if (route === "/diaries") {
      if (request.method === "GET") {
        const date = (url.searchParams.get("date") ?? "").trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          this.json(response, 200, { diaries: this.host.diariesOfDate(date) });
          return;
        }
        // 带 from/to 时返回该日期区间（日历页/Android 只读展示）；没有 from/to 保持旧行为（date / limit）
        const fromRaw = (url.searchParams.get("from") ?? "").trim();
        const toRaw = (url.searchParams.get("to") ?? "").trim();
        if (fromRaw || toRaw) {
          try {
            const range = this.host.calendar.parseRange(fromRaw, toRaw);
            this.json(response, 200, { diaries: this.host.listDiariesBetween(range.from, range.to) });
          } catch (error) {
            this.calendarError(response, error);
          }
          return;
        }
        const limit = Number(url.searchParams.get("limit") ?? 200) || 200;
        this.json(response, 200, { diaries: this.host.listDiaries(limit) });
        return;
      }
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
        const text = typeof body.text === "string" ? body.text.trim() : "";
        const media = Array.isArray(body.media)
          ? (body.media as Record<string, unknown>[])
              .filter((item) => item && typeof item.mediaId === "string")
              .map((item) => ({
                mediaId: String(item.mediaId),
                kind:
                  item.kind === "sticker" || item.kind === "file" || item.kind === "video"
                    ? (item.kind as "sticker" | "file" | "video")
                    : ("image" as const),
                name: typeof item.name === "string" ? item.name : undefined,
                size: Number(item.size ?? 0) || undefined,
              }))
          : [];
        // 只记心情也算一篇（没文字没附件但有心情）
        const hasMood = typeof body.mood === "string" && body.mood.trim().length > 0;
        if (!text && media.length === 0 && !hasMood) {
          this.json(response, 400, { error: "text 为空且没有附件" });
          return;
        }
        const author = body.author === "pc" || body.sender === "pc" ? "pc" : "dsh";
        const date = typeof body.date === "string" ? body.date.trim() : "";
        const mood = typeof body.mood === "string" ? body.mood.trim() : "";
        this.json(response, 200, {
          ok: true,
          diary: this.host.addDiary({ date, author, text, media, mood }),
        });
        return;
      }
      if (request.method === "DELETE") {
        const id = (url.searchParams.get("id") ?? "").trim();
        this.json(response, 200, { ok: this.host.removeDiary(id) });
        return;
      }
    }

    // ---- 日历 / 任务 / 提醒（桌面 UI、DSH 插件、Android 共用同一套业务；WS 走 host.onFrame 的 calendar 帧） ----
    if (request.method === "GET" && route === "/calendar/holiday-status") {
      this.json(response, 200, this.host.holidayInfo());
      return;
    }
    if (request.method === "POST" && route === "/calendar/holiday-refresh") {
      try {
        this.json(response, 200, await this.host.refreshHolidays());
      } catch (error) {
        this.json(response, 400, { error: error instanceof Error ? error.message : "更新节假日数据失败" });
      }
      return;
    }
    // ---- DeepSeek 官方服务状态（status.deepseek.com） ----
    // GET 只读当前缓存；首次访问才会启动主机后台轮询，不会等网络、不阻塞聊天。
    if (request.method === "GET" && route === "/deepseek-status") {
      this.json(response, 200, this.host.deepseekStatus());
      return;
    }
    // POST 手动强制刷新一次（桌面按钮 / 手机 WS refresh 帧共用主机这同一条路径）。
    if (request.method === "POST" && route === "/deepseek-status/refresh") {
      try {
        this.json(response, 200, await this.host.refreshDeepseekStatus());
      } catch (error) {
        this.json(response, 400, { error: error instanceof Error ? error.message : "刷新 DeepSeek 服务状态失败" });
      }
      return;
    }
    if (route === "/calendar") {
      if (request.method === "GET") {
        try {
          this.json(response, 200, this.host.calendarList(url.searchParams.get("from"), url.searchParams.get("to")));
        } catch (error) {
          this.calendarError(response, error);
        }
        return;
      }
      if (request.method === "POST") {
        try {
          const body = await this.body(request);
          const created = this.host.createCalendarItem(body);
          // 响应瘦身：只回首条/当前行 + 创建行数，系列其余行由 GET 拉
          this.json(response, 200, { ok: true, item: created.item, created: created.created });
        } catch (error) {
          this.calendarError(response, error);
        }
        return;
      }
      if (request.method === "PATCH") {
        try {
          const body = await this.body(request);
          const updated = this.host.updateCalendarItem(body);
          this.json(response, 200, { ok: true, item: updated.item, updated: updated.updated });
        } catch (error) {
          this.calendarError(response, error);
        }
        return;
      }
      if (request.method === "DELETE") {
        try {
          const removed = this.host.deleteCalendarItem(
            url.searchParams.get("id") ?? "",
            url.searchParams.get("scope") ?? undefined,
          );
          this.json(response, 200, { ok: true, removed: removed.removed });
        } catch (error) {
          this.calendarError(response, error);
        }
        return;
      }
    }

    // 完成 / 取消完成（默认 done=true）
    if (request.method === "POST" && route === "/calendar/complete") {
      try {
        const body = await this.body(request);
        this.json(response, 200, { ok: true, item: this.host.completeCalendarItem(body.id, body.done) });
      } catch (error) {
        this.calendarError(response, error);
      }
      return;
    }

    // 稍后提醒（1–120 分钟）
    if (request.method === "POST" && route === "/calendar/snooze") {
      try {
        const body = await this.body(request);
        this.json(response, 200, { ok: true, item: this.host.snoozeCalendarItem(body.id, body.minutes) });
      } catch (error) {
        this.calendarError(response, error);
      }
      return;
    }

    // 插件认领 AI 聊天批次：取消 45 秒兜底
    if (request.method === "POST" && route === "/calendar/claim") {
      try {
        const body = await this.body(request);
        const batchId = typeof body.batchId === "string" ? body.batchId.trim() : "";
        if (!batchId) {
          this.json(response, 400, { error: "缺少 batchId" });
          return;
        }
        this.json(response, 200, { ok: true, claimed: this.host.claimCalendarBatch(batchId) });
      } catch (error) {
        this.calendarError(response, error);
      }
      return;
    }

    // ---- 声音插件的音色列表（插件上报 → 桌面「本对话设置」下拉框） ----
    if (route === "/voice-options") {
      if (request.method === "GET") {
        this.json(response, 200, {
          ...this.host.voiceOptions(),
          pluginOnline: this.host.pluginOnline,
          pluginName: this.host.pluginName,
        });
        return;
      }
      if (request.method === "POST") {
        const body = await this.body(request);
        this.host.setVoiceOptions({ voices: body.voices, defaults: body.defaults });
        this.json(response, 200, { ok: true });
        return;
      }
    }

    // ---- 行为层旋钮（设置页滑块 → 插件轮询读到） ----
    if (route === "/behavior") {
      if (request.method === "GET") {
        this.json(response, 200, this.host.behaviorPrefs());
        return;
      }
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
        const patch: Record<string, number> = {};
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === "number") patch[key] = value;
        }
        this.json(response, 200, this.host.saveBehaviorPrefs(patch));
        return;
      }
    }

    // ---- 人格（AI 的系统提示） ----
    if (route === "/persona/quiz") {
      if (request.method === "GET") {
        this.json(response, 200, personaQuizMeta());
        return;
      }
      if (request.method === "POST") {
        try {
          const body = await this.body(request);
          this.json(response, 200, generatePersonaFromQuiz(body));
        } catch (error) {
          if (error instanceof PersonaQuizError) this.json(response, error.status, { error: error.message });
          else this.json(response, 400, { error: error instanceof Error ? error.message : "生成人格卡失败" });
        }
        return;
      }
    }

    if (route === "/persona") {
      if (request.method === "GET") {
        this.json(response, 200, { markdown: this.host.personaMarkdown() });
        return;
      }
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as { markdown?: string };
        const markdown = typeof body.markdown === "string" ? body.markdown : "";
        this.host.savePersona(markdown);
        this.json(response, 200, { ok: true, length: markdown.length });
        return;
      }
    }

    if (request.method === "GET" && route === "/persona/template") {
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
        this.json(response, 404, { error: "模板还没生成" });
      }
      return;
    }

    // ---- 对话翻译（#5）：译文由主机管理；插件通过 /translate/result 回报 ----
    if (request.method === "GET" && route === "/translations") {
      const chatId = (url.searchParams.get("chatId") ?? "").trim();
      this.json(response, 200, { translations: this.host.translationsForChat(chatId || undefined) });
      return;
    }

    if (request.method === "POST" && route === "/translate") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.requestTranslation(body.messageId, { force: body.force === true }));
      } catch (error) {
        if (error instanceof TranslationError) this.json(response, error.status, { error: error.message });
        else this.json(response, 400, { error: error instanceof Error ? error.message : "翻译失败" });
      }
      return;
    }

    if (request.method === "POST" && route === "/translate/result") {
      try {
        const body = await this.body(request);
        this.json(response, 200, this.host.handleTranslationResult(body));
      } catch (error) {
        this.json(response, 400, { error: error instanceof Error ? error.message : "翻译结果无法处理" });
      }
      return;
    }

    if (request.method === "POST" && route === "/translate/test") {
      try {
        const body = await this.body(request);
        this.json(response, 200, await this.host.testDeepSeekConnection(body));
      } catch (error) {
        if (error instanceof TranslationError) this.json(response, error.status, { error: error.message });
        else this.json(response, 400, { error: error instanceof Error ? error.message : "DeepSeek 连接测试失败" });
      }
      return;
    }

    // ---- 存储占用 / 清理 ----
    if (route === "/storage") {
      if (request.method === "GET") {
        this.json(response, 200, this.host.storageStats());
        return;
      }
      if (request.method === "POST") {
        this.json(response, 200, { ok: true, ...this.host.cleanOrphans() });
        return;
      }
    }

    // ---- 模型下载：给用户照着画的模板 ----
    if (request.method === "GET" && route.startsWith("/deco/template/")) {
      const kind = route.slice("/deco/template/".length);
      const file = {
        bubble: "bubble_template.png",
        frame: "frame_template.png",
        background: "background_template.png",
        pendant: "pendant_template.png",
      }[kind];
      if (!file) {
        this.json(response, 404, { error: "没有这套模板" });
        return;
      }
      const full = path.join(this.host.decoDir, "templates", file);
      try {
        const data = readFileSync(full);
        response.writeHead(200, {
          "content-type": "image/png",
          "content-disposition": 'attachment; filename="' + file + '"',
          "content-length": String(data.byteLength),
          "cache-control": "no-store",
        });
        response.end(data);
      } catch {
        this.json(response, 404, { error: "模板还没生成" });
      }
      return;
    }

if (request.method === "GET" && route.startsWith("/media/")) {
      const id = route.slice("/media/".length);
      if (!isValidMediaId(id)) {
        this.json(response, 404, { error: "媒体不存在" });
        return;
      }
      const record = this.host.mediaRecord(id);
      const file = this.host.mediaPathFor(id);
      if (!record || !existsSync(file)) {
        this.json(response, 404, { error: "媒体不存在" });
        return;
      }
      const stat = statSync(file);
      const mime = readMediaMime(file);
      const inline = mime === "image/png" || mime === "image/jpeg" ||
        mime === "image/gif" || mime === "image/webp" || mime === "image/avif";
      response.writeHead(200, {
        "content-type": mime,
        "content-length": String(stat.size),
        "content-disposition": contentDisposition(record.name, inline ? "inline" : "attachment"),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        // <img> can display a same-origin/loopback resource without CORS. Do not
        // grant arbitrary websites script-readable access to private chat media.
        "cache-control": "private, no-store",
      });
      this.pipeFile(file, response);
      return;
    }
    // ---- 装扮资源（给渲染进程直接用，和 47801 的 /deco 同一份文件） ----
    if ((request.method === "GET" || request.method === "HEAD") && route.startsWith("/deco/")) {
      const name = route.slice("/deco/".length);
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
        this.json(response, 404, { error: "没有这个资源" });
        return;
      }
      const file = path.join(this.host.decoDir, name);
      if (!existsSync(file)) {
        this.json(response, 404, { error: "没有这个资源" });
        return;
      }
      const stat = statSync(file);
      response.writeHead(200, {
        "content-type": name.endsWith(".png") ? "image/png" : "application/octet-stream",
        "content-length": String(stat.size),
        "cache-control": "public, max-age=31536000, immutable",
        "access-control-allow-origin": "*",
      });
      this.pipeFile(file, response);
      return;
    }

    // ---- 自定义头像（本机设置页用；手机走 deco 帧的 avatar op） ----
    if (route === "/avatar" && (request.method === "POST" || request.method === "PATCH")) {
      const body = await this.body(request);
      const owner = String(body.owner ?? "pc");
      const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
      if (owner !== "pc" && owner !== "dsh" && !/^dev_[A-Za-z0-9_-]+$/.test(owner)) {
        this.json(response, 400, { error: "不认识的 owner" });
        return;
      }
      this.host.setAvatar(owner, mediaId);
      this.json(response, 200, { ok: true, avatars: this.host.avatars() });
      return;
    }

    // ---- 装扮 ----
    if (route === "/deco") {
      if (request.method === "GET") {
        this.json(response, 200, {
          enabled: this.host.decoEnabled,
          catalog: this.host.catalog,
          selection: this.host.decorationSelection("pc"),
          aiSelection: this.host.decorationSelection("dsh"),
          self: this.host.decorationDoc("pc"),
          peer: this.host.decorationDoc(this.host.peer?.deviceId ?? "mobile"),
          byUser: this.host.decorationByUser(),
          avatars: this.host.avatars(),
          custom: this.host.listCustom(),
        });
        return;
      }
      if (request.method === "POST" || request.method === "PATCH") {
        const body = await this.body(request);
        // ?owner=mobile 可以替对端写测试数据；正常流程里手机走 deco 帧自己上报
        const owner = url.searchParams.get("owner") || "pc";
        const next = this.host.saveDecorationSelection(owner, body);
        this.host.pushDecoState();
        this.json(response, 200, { ok: true, selection: next });
        return;
      }
    }

    if (request.method === "GET" && route === "/history") {
      const chatId = url.searchParams.get("chatId") ?? "";
      const limit = clampInt(url.searchParams.get("limit"), 300, 1, 2000);
      const messages = chatId
        ? this.host.store.messagesOf(chatId, limit)
        : this.host.store.recent(limit);
      this.json(response, 200, { messages: messages.map(messageToJson) });
      return;
    }

    // 导出聊天记录：?chatId=&format=json|txt
    if (request.method === "GET" && route === "/export") {
      const chatId = url.searchParams.get("chatId") ?? "";
      const format = (url.searchParams.get("format") ?? "json").toLowerCase();
      const messages = chatId ? this.host.store.messagesOf(chatId, 100000) : this.host.store.recent(100000);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const who = (sender: string) => (sender === "mobile" ? "手机" : sender === "dsh" ? "大肥鱼" : "电脑");
      const body =
        format === "txt"
          ? messages
              .map((message) => {
                const at = new Date(message.ts).toLocaleString("zh-CN");
                const payload = message.payload as { type: string; text?: string };
                const text = payload.type === "text" ? payload.text ?? "" : "[" + payload.type + "]";
                return at + "  " + who(message.sender) + ": " + text;
              })
              .join("\n")
          : JSON.stringify({ exportedAt: Date.now(), chatId, messages: messages.map(messageToJson) }, null, 2);
      const name = "whalechat-" + (chatId || "all") + "-" + stamp + (format === "txt" ? ".txt" : ".json");
      response.writeHead(200, {
        "content-type": format === "txt" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="' + name + '"',
      });
      response.end(body);
      return;
    }

    if (request.method === "POST" && route === "/messages/batch-delete") {
      const body = JSON.parse((await readBody(request)).toString("utf8")) as { ids?: unknown };
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
      let removed = 0;
      for (const id of ids) {
        try {
          // 走 host 的统一入口：内存列表、对端 delete 帧、UI 事件都要跟着更新
          this.host.deleteMessage(id);
          removed += 1;
        } catch {
          // 单条失败不影响其它
        }
      }
      this.json(response, 200, { removed });
      return;
    }

    // 编辑消息正文
    if (request.method === "POST" && route === "/messages/edit") {
      const body = JSON.parse((await readBody(request)).toString("utf8")) as { id?: unknown; text?: unknown };
      const id = typeof body.id === "string" ? body.id : "";
      const text = typeof body.text === "string" ? body.text : "";
      const updated = id && text.trim() ? this.host.editMessage(id, text) : null;
      if (!updated) {
        this.json(response, 400, { error: "改不了这条消息" });
        return;
      }
      this.json(response, 200, { message: updated });
      return;
    }

    // 撤销删除：10 秒内的删除可以从缓冲区里捡回来
    if (request.method === "POST" && route === "/messages/undo-delete") {
      const body = JSON.parse((await readBody(request)).toString("utf8")) as { ids?: unknown };
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
      this.json(response, 200, this.host.undoDelete(ids));
      return;
    }

    if (request.method === "GET" && route === "/messages") {
      const after = clampInt(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER);
      const from = url.searchParams.get("from");
      const chatId = url.searchParams.get("chatId");
      const wait = clampInt(url.searchParams.get("wait"), 0, 0, 30);
      const deadline = Date.now() + wait * 1000;
      let found = this.messagesAfter(after, from, chatId);
      while (found.length === 0 && Date.now() < deadline) {
        await delay(300);
        found = this.messagesAfter(after, from, chatId);
      }
      this.json(response, 200, {
        messages: found.map(messageToJson),
        cursor: found.length ? found[found.length - 1]!.seq : after,
      });
      return;
    }

    if (request.method === "POST" && route === "/send") {
      const body = await this.body(request);
      const text = String(body.text ?? "").trim();
      if (!text) {
        this.json(response, 400, { error: "text 不能为空" });
        return;
      }
      const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      const replyTo = typeof body.replyTo === "string" && body.replyTo ? body.replyTo : undefined;
      const message = await this.host.sendText(text, { chatId, replyTo });
      this.json(response, 200, { message });
      return;
    }

    if (request.method === "POST" && route === "/reply") {
      const body = await this.body(request);
      const text = String(body.text ?? "").trim();
      if (!text) {
        this.json(response, 400, { error: "text 不能为空" });
        return;
      }
      const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : "ai:default";
      const reasoning =
        typeof body.reasoning === "string" && body.reasoning.trim() ? body.reasoning.trim() : undefined;
      const message = await this.host.replyAsDsh(chatId, text, reasoning);
      this.json(response, 200, { message });
      return;
    }

    if (request.method === "POST" && route === "/read") {
      const body = await this.body(request);
      const seq = Number(body.seq ?? 0);
      this.host.markReadUpTo(Number.isFinite(seq) ? seq : 0);
      this.json(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && route === "/typing") {
      const body = await this.body(request);
      this.host.sendTyping(Boolean(body.typing));
      this.json(response, 200, { ok: true });
      return;
    }

    if (request.method === "GET" && route === "/search") {
      const query = url.searchParams.get("q") ?? "";
      this.json(response, 200, { messages: this.host.search(query) });
      return;
    }

    if (request.method === "POST" && route === "/message/delete") {
      const body = await this.body(request);
      this.host.deleteMessage(String(body.id ?? ""));
      this.json(response, 200, { ok: true });
      return;
    }

    // 插件要能把用户发来的音频/视频取回去（本地回环，不对外）
    if (request.method === "GET" && route === "/media") {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[a-f0-9]{16,128}$/.test(id)) {
        this.json(response, 400, { error: "bad media id" });
        return;
      }
      // createReadStream / statSync / existsSync 已在文件顶部导入
      const file = path.join(this.host.paths.mediaDir, id);
      if (!existsSync(file)) {
        this.json(response, 404, { error: "not found" });
        return;
      }
      const size = statSync(file).size;
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(size),
        "access-control-allow-origin": "*",
      });
      this.pipeFile(file, response);
      return;
    }

    if (request.method === "POST" && route === "/upload") {
      const name = url.searchParams.get("name") ?? "file";
      const mime = url.searchParams.get("mime") ?? "application/octet-stream";
      const bytes = await readBody(request, 300 * 1024 * 1024);
      const record = await this.host.saveMedia(bytes, name, mime);
      this.json(response, 200, { id: record.id, name: record.name, size: record.size, mime: record.mime });
      return;
    }

    if (request.method === "POST" && route === "/send-media") {
      const body = await this.body(request);
      const payload = this.buildMediaPayload(body);
      if (!payload) {
        this.json(response, 400, { error: "媒体参数不完整" });
        return;
      }
      const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      const sender = typeof body.sender === "string" && body.sender ? body.sender : "pc";
      const message = await this.host.addOutgoing(payload, { chatId, sender });
      this.json(response, 200, { message });
      return;
    }

    // ---- 自定义装饰：上传 / 列表 / 删除 ----
    if (route === "/deco/custom") {
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
        const kind = body.kind;
        if (kind !== "bubble" && kind !== "frame" && kind !== "background" && kind !== "pendant") {
          this.json(response, 400, { error: "kind 必须是 bubble/frame/background/pendant" });
          return;
        }
        const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
        if (!mediaId || !this.host.hasMedia(mediaId)) {
          this.json(response, 400, { error: "mediaId 无效" });
          return;
        }
        const name = (typeof body.name === "string" && body.name.trim()) || "我的装饰";
        const row = this.host.addCustom({
          kind,
          name: name.slice(0, 24),
          mediaId,
          meta: (body.meta ?? {}) as Record<string, unknown>,
        });
        this.json(response, 200, { ok: true, id: row.id, custom: this.host.listCustom() });
        return;
      }
      if (request.method === "GET") {
        this.json(response, 200, { custom: this.host.listCustom() });
        return;
      }
      if (request.method === "DELETE") {
        const id = new URL(request.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
        this.json(response, 200, { ok: this.host.removeCustom(id) });
        return;
      }
    }

    // ---- 装扮资源（给渲染进程直接用，和 47801 的 /deco 同一份文件） ----
    if ((request.method === "GET" || request.method === "HEAD") && route.startsWith("/deco/")) {
      const name = route.slice("/deco/".length);
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
        this.json(response, 404, { error: "没有这个资源" });
        return;
      }
      const file = path.join(this.host.decoDir, name);
      if (!existsSync(file)) {
        this.json(response, 404, { error: "没有这个资源" });
        return;
      }
      const stat = statSync(file);
      response.writeHead(200, {
        "content-type": name.endsWith(".png") ? "image/png" : "application/octet-stream",
        "content-length": String(stat.size),
        "cache-control": "public, max-age=31536000, immutable",
        "access-control-allow-origin": "*",
      });
      this.pipeFile(file, response);
      return;
    }

    // ---- 自定义头像（本机设置页用；手机走 deco 帧的 avatar op） ----
    if (route === "/avatar" && (request.method === "POST" || request.method === "PATCH")) {
      const body = await this.body(request);
      const owner = String(body.owner ?? "pc");
      const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
      if (owner !== "pc" && owner !== "dsh" && !/^dev_[A-Za-z0-9_-]+$/.test(owner)) {
        this.json(response, 400, { error: "不认识的 owner" });
        return;
      }
      this.host.setAvatar(owner, mediaId);
      this.json(response, 200, { ok: true, avatars: this.host.avatars() });
      return;
    }

    // ---- 装扮 ----
    if (route === "/deco") {
      if (request.method === "GET") {
        this.json(response, 200, {
          enabled: this.host.decoEnabled,
          catalog: this.host.catalog,
          selection: this.host.decorationSelection("pc"),
          aiSelection: this.host.decorationSelection("dsh"),
          self: this.host.decorationDoc("pc"),
          peer: this.host.decorationDoc(this.host.peer?.deviceId ?? "mobile"),
          byUser: this.host.decorationByUser(),
          avatars: this.host.avatars(),
          custom: this.host.listCustom(),
        });
        return;
      }
      if (request.method === "POST" || request.method === "PATCH") {
        const body = await this.body(request);
        // ?owner=mobile 可以替对端写测试数据；正常流程里手机走 deco 帧自己上报
        const owner = url.searchParams.get("owner") || "pc";
        const next = this.host.saveDecorationSelection(owner, body);
        this.host.pushDecoState();
        this.json(response, 200, { ok: true, selection: next });
        return;
      }
    }

    if (request.method === "GET" && route === "/history") {
      const chatId = url.searchParams.get("chatId") ?? "";
      const limit = clampInt(url.searchParams.get("limit"), 300, 1, 2000);
      const messages = chatId
        ? this.host.store.messagesOf(chatId, limit)
        : this.host.store.recent(limit);
      this.json(response, 200, { messages: messages.map(messageToJson) });
      return;
    }

    // 导出聊天记录：?chatId=&format=json|txt
    if (request.method === "GET" && route === "/export") {
      const chatId = url.searchParams.get("chatId") ?? "";
      const format = (url.searchParams.get("format") ?? "json").toLowerCase();
      const messages = chatId ? this.host.store.messagesOf(chatId, 100000) : this.host.store.recent(100000);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const who = (sender: string) => (sender === "mobile" ? "手机" : sender === "dsh" ? "大肥鱼" : "电脑");
      const body =
        format === "txt"
          ? messages
              .map((message) => {
                const at = new Date(message.ts).toLocaleString("zh-CN");
                const payload = message.payload as { type: string; text?: string };
                const text = payload.type === "text" ? payload.text ?? "" : "[" + payload.type + "]";
                return at + "  " + who(message.sender) + ": " + text;
              })
              .join("\n")
          : JSON.stringify({ exportedAt: Date.now(), chatId, messages: messages.map(messageToJson) }, null, 2);
      const name = "whalechat-" + (chatId || "all") + "-" + stamp + (format === "txt" ? ".txt" : ".json");
      response.writeHead(200, {
        "content-type": format === "txt" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="' + name + '"',
      });
      response.end(body);
      return;
    }

    if (request.method === "GET" && route === "/messages") {
      const after = clampInt(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER);
      const from = url.searchParams.get("from");
      const chatId = url.searchParams.get("chatId");
      const wait = clampInt(url.searchParams.get("wait"), 0, 0, 30);
      const deadline = Date.now() + wait * 1000;
      let found = this.messagesAfter(after, from, chatId);
      while (found.length === 0 && Date.now() < deadline) {
        await delay(300);
        found = this.messagesAfter(after, from, chatId);
      }
      this.json(response, 200, {
        messages: found.map(messageToJson),
        cursor: found.length ? found[found.length - 1]!.seq : after,
      });
      return;
    }

    if (request.method === "POST" && route === "/send") {
      const body = await this.body(request);
      const text = String(body.text ?? "").trim();
      if (!text) {
        this.json(response, 400, { error: "text 不能为空" });
        return;
      }
      const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      const message = await this.host.sendText(text, { chatId });
      this.json(response, 200, { message });
      return;
    }

    if (request.method === "POST" && route === "/reply") {
      const body = await this.body(request);
      const text = String(body.text ?? "").trim();
      if (!text) {
        this.json(response, 400, { error: "text 不能为空" });
        return;
      }
      const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : "ai:default";
      const reasoning =
        typeof body.reasoning === "string" && body.reasoning.trim() ? body.reasoning.trim() : undefined;
      const message = await this.host.replyAsDsh(chatId, text, reasoning);
      this.json(response, 200, { message });
      return;
    }

    if (request.method === "POST" && route === "/read") {
      const body = await this.body(request);
      const seq = Number(body.seq ?? 0);
      this.host.markReadUpTo(Number.isFinite(seq) ? seq : 0);
      this.json(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && route === "/typing") {
      const body = await this.body(request);
      this.host.sendTyping(Boolean(body.typing));
      this.json(response, 200, { ok: true });
      return;
    }

    if (request.method === "GET" && route === "/search") {
      const query = url.searchParams.get("q") ?? "";
      this.json(response, 200, { messages: this.host.search(query) });
      return;
    }

    if (request.method === "POST" && route === "/message/delete") {
      const body = await this.body(request);
      this.host.deleteMessage(String(body.id ?? ""));
      this.json(response, 200, { ok: true });
      return;
    }

    // 插件要能把用户发来的音频/视频取回去（本地回环，不对外）
    if (request.method === "GET" && route === "/media") {
      const id = url.searchParams.get("id") ?? "";
      if (!/^[a-f0-9]{16,128}$/.test(id)) {
        this.json(response, 400, { error: "bad media id" });
        return;
      }
      // createReadStream / statSync / existsSync 已在文件顶部导入
      const file = path.join(this.host.paths.mediaDir, id);
      if (!existsSync(file)) {
        this.json(response, 404, { error: "not found" });
        return;
      }
      const size = statSync(file).size;
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(size),
        "access-control-allow-origin": "*",
      });
      this.pipeFile(file, response);
      return;
    }

    if (request.method === "POST" && route === "/upload") {
      const name = url.searchParams.get("name") ?? "file";
      const mime = url.searchParams.get("mime") ?? "application/octet-stream";
      const bytes = await readBody(request, 300 * 1024 * 1024);
      const record = await this.host.saveMedia(bytes, name, mime);
      this.json(response, 200, { id: record.id, name: record.name, size: record.size, mime: record.mime });
      return;
    }

    if (request.method === "POST" && route === "/send-media") {
      const body = await this.body(request);
      const payload = this.buildMediaPayload(body);
      if (!payload) {
        this.json(response, 400, { error: "媒体参数不完整" });
        return;
      }
      const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      const sender = typeof body.sender === "string" && body.sender ? body.sender : "pc";
      const message = await this.host.addOutgoing(payload, { chatId, sender });
      this.json(response, 200, { message });
      return;
    }

    // ---- 自定义装饰：上传 / 列表 / 删除 ----
    if (route === "/deco/custom") {
      if (request.method === "POST") {
        const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
        const kind = body.kind;
        if (kind !== "bubble" && kind !== "frame" && kind !== "background" && kind !== "pendant") {
          this.json(response, 400, { error: "kind 必须是 bubble/frame/background/pendant" });
          return;
        }
        const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
        if (!mediaId || !this.host.hasMedia(mediaId)) {
          this.json(response, 400, { error: "mediaId 无效" });
          return;
        }
        const name = (typeof body.name === "string" && body.name.trim()) || "我的装饰";
        const row = this.host.addCustom({
          kind,
          name: name.slice(0, 24),
          mediaId,
          meta: (body.meta ?? {}) as Record<string, unknown>,
        });
        this.json(response, 200, { ok: true, id: row.id, custom: this.host.listCustom() });
        return;
      }
      if (request.method === "GET") {
        this.json(response, 200, { custom: this.host.listCustom() });
        return;
      }
      if (request.method === "DELETE") {
        const id = new URL(request.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
        this.json(response, 200, { ok: this.host.removeCustom(id) });
        return;
      }
    }


    // ---- 空间：说说 / 相册 / 留言 ----

    if (route === "/space/visit" && request.method === "POST") {
      const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
      this.host.store.recordVisit(String(body.visitor ?? "pc"));
      this.json(response, 200, { visits: this.host.store.listVisits(8) });
      return;
    }
    if (route === "/space/visits" && request.method === "GET") {
      this.json(response, 200, { visits: this.host.store.listVisits(8) });
      return;
    }
    if (route === "/moments" && request.method === "GET") {
      this.json(response, 200, { moments: this.host.store.listMoments(60) });
      return;
    }

    if (route === "/moments" && request.method === "POST") {
      const body = await this.body(request);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const images = Array.isArray(body.images) ? body.images.filter((x) => typeof x === "string") : [];
      if (!text && images.length === 0) {
        this.json(response, 400, { error: "写点什么再发" });
        return;
      }
      const author = body.author === "dsh" ? "dsh" : "pc";
      const moment = this.host.store.addMoment({ author, text, images });
      this.host.notifyMomentsChanged();
      this.json(response, 200, { moment });
      return;
    }

    if (route === "/moments" && request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (id) this.host.store.deleteMoment(id);
      if (id) this.host.notifyMomentsChanged();
      this.json(response, 200, { ok: true });
      return;
    }

    if (route === "/moments/comment/delete" && request.method === "POST") {
      const body = JSON.parse((await readBody(request)).toString("utf8")) as Record<string, unknown>;
      const comment = this.host.store.findComment(String(body.id ?? ""));
      if (comment && comment.author === "pc") this.host.store.deleteComment(comment.id);
      if (comment && comment.author === "pc") this.host.notifyMomentsChanged();
      this.json(response, 200, { moments: this.host.store.listMoments(60) });
      return;
    }
    if (route === "/moments/like" && request.method === "POST") {
      const body = await this.body(request);
      const id = typeof body.id === "string" ? body.id : "";
      const result = this.host.store.toggleLike(id, "pc");
      this.host.notifyMomentsChanged();
      this.json(response, 200, { ok: true, ...result, moments: this.host.store.listMoments(60) });
      return;
    }

    if (route === "/moments/comment" && request.method === "POST") {
      const body = await this.body(request);
      const id = typeof body.id === "string" ? body.id : "";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!id || !text) {
        this.json(response, 400, { error: "缺少内容" });
        return;
      }
      const author = body.author === "dsh" ? "dsh" : "pc";
      this.host.store.addComment(id, author, text);
      this.host.notifyMomentsChanged();
      this.json(response, 200, { ok: true, moments: this.host.store.listMoments(60) });
      return;
    }

    if (route === "/photos" && request.method === "GET") {
      const album = url.searchParams.get("album") ?? "";
      this.json(response, 200, { photos: this.host.store.listPhotos(album) });
      return;
    }

    if (route === "/photos" && request.method === "POST") {
      const body = await this.body(request);
      const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
      if (!mediaId) {
        this.json(response, 400, { error: "缺少 mediaId" });
        return;
      }
      const photo = this.host.store.addPhoto({
        mediaId,
        caption: typeof body.caption === "string" ? body.caption : "",
        album: typeof body.album === "string" && body.album ? body.album : "默认",
      });
      this.json(response, 200, { photo });
      return;
    }

    if (route === "/photos" && request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (id) this.host.store.deletePhoto(id);
      this.json(response, 200, { ok: true });
      return;
    }

    if (route === "/guestbook" && request.method === "GET") {
      this.json(response, 200, { notes: this.host.store.listGuestbook(100) });
      return;
    }

    if (route === "/guestbook" && request.method === "POST") {
      const body = await this.body(request);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        this.json(response, 400, { error: "写点什么" });
        return;
      }
      const author = body.author === "dsh" ? "dsh" : "pc";
      const replyTo = typeof body.replyTo === "string" && body.replyTo ? body.replyTo : undefined;
      const note = this.host.store.addGuestbookNote(author, text, replyTo);
      this.json(response, 200, { note });
      return;
    }

    if (route === "/guestbook" && request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (id) this.host.store.deleteGuestbookNote(id);
      this.json(response, 200, { ok: true });
      return;
    }

    if (route === "/prefs") {
      if (request.method === "GET") {
        this.json(response, 200, { prefs: this.host.prefsJson() });
        return;
      }
      if (request.method === "PUT" || request.method === "POST") {
        const body = await this.body(request);
        const prefs = await this.host.savePrefs(body as Record<string, unknown>);
        this.json(response, 200, { prefs });
        return;
      }
    }

    if (request.method === "POST" && route === "/pair/begin") {
      const session = this.host.beginPairing();
      this.json(response, 200, {
        code: this.host.pairingCode,
        token: session.token,
        host: session.hostAddress,
        port: session.port,
        expiresAt: session.expiresAt,
        publicKey: session.publicKeyBase64,
      });
      return;
    }

    if (request.method === "POST" && route === "/pair/cancel") {
      this.host.cancelPairing();
      this.json(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && route === "/unpair") {
      const body = await this.body(request);
      await this.host.unpair(typeof body.deviceId === "string" ? body.deviceId : undefined);
      this.json(response, 200, { ok: true, devices: this.host.listDevices() });
      return;
    }

    if (request.method === "GET" && route === "/devices") {
      this.json(response, 200, { devices: this.host.listDevices(), phoneOnline: this.host.phoneOnline });
      return;
    }

    // 某条消息各设备的回执（多设备调试用）
    if (request.method === "GET" && route === "/acks") {
      const id = url.searchParams.get("id") ?? "";
      this.json(response, 200, { messageId: id, acks: id ? this.host.store.acksOf(id) : [] });
      return;
    }

    // 运行日志尾部（诊断用）
    if (request.method === "GET" && route === "/logs") {
      const tail = clampInt(url.searchParams.get("tail"), 200, 10, 2000);
      try {
        const { readFileSync } = await import("node:fs");
        const text = readFileSync(this.host.paths.logPath, "utf8");
        const lines = text.split("\n").filter((line) => line.length > 0);
        this.json(response, 200, { path: this.host.paths.logPath, lines: lines.slice(-tail) });
      } catch (error) {
        this.json(response, 500, { lines: [], error: "日志读取失败" });
      }
      return;
    }

    if (request.method === "POST" && route === "/bridge/restart") {
      // AI 已经只走 DSH 插件（跑在 DSH 进程里），主机不再代管任何桥
      this.json(response, 410, { error: "已改为 DSH 插件模式，主机不再拉起桥" });
      return;
    }

    this.json(response, 404, { error: "not found" });
  }

  private buildMediaPayload(body: Record<string, unknown>): MessagePayload | null {
    const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
    if (!mediaId) return null;
    const size = Number(body.size ?? 0) || undefined;
    const mimeType = typeof body.mimeType === "string" ? body.mimeType : undefined;
    const kind = String(body.kind ?? "file");
    const thumbMediaId = typeof body.thumbMediaId === "string" && body.thumbMediaId ? body.thumbMediaId : undefined;
    const durationMs = Number(body.durationMs ?? 0) || 0;
    if (kind === "image") {
      return {
        type: "image", mediaId, size, mimeType,
        width: Number(body.width ?? 0) || undefined,
        height: Number(body.height ?? 0) || undefined,
        caption: typeof body.caption === "string" ? body.caption : undefined,
        ...(thumbMediaId ? { thumbMediaId } : {}),
      };
    }
    if (kind === "sticker") {
      // 表情包：媒体本身是 .wstk，名字只做展示
      return {
        type: "sticker",
        mediaId,
        name: typeof body.name === "string" ? body.name : "",
        stickerId: mediaId,
        size,
        mimeType,
      } as MessagePayload;
    }
    if (kind === "video") {
      return { type: "video", mediaId, durationMs, size, mimeType };
    }
    if (kind === "voice") {
      // 名字留一手：老的 mp3 / wav 附件曾被当成语音条发出去，界面上要靠名字把它显示成文件
      const voiceName = typeof body.name === "string" && body.name ? body.name : undefined;
      return {
        type: "voice",
        mediaId,
        durationMs,
        size,
        mimeType: mimeType ?? "audio/aac",
        ...(voiceName ? { name: voiceName } : {}),
      };
    }
    return {
      type: "file", mediaId,
      name: typeof body.name === "string" && body.name ? body.name : "file",
      size: Number(body.size ?? 0),
      mimeType: mimeType ?? "application/octet-stream",
    };
  }

  private messagesAfter(after: number, from: string | null, chatId: string | null): WhaleMessage[] {
    // The in-memory host.messages list is intentionally capped for UI rendering.
    // Incremental history must read SQLite so clients can catch up beyond that window.
    return this.host.store.afterFiltered(after, { from, chatId, limit: 500 });
  }

  /** 日历接口错误 → JSON：业务校验 400 / 不存在 404、请求体坏了 400、其余 500。 */
  private calendarError(response: ServerResponse, error: unknown): void {
    if (error instanceof CalendarError) {
      this.json(response, error.status, { error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof SyntaxError || message.startsWith("请求体")) {
      this.json(response, 400, { error: "请求体不是合法的 JSON 对象" });
      return;
    }
    this.json(response, 500, { error: "服务器内部错误" });
  }

  private pipeFile(file: string, response: ServerResponse): void {
    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
  }

  /** 备份/恢复错误 → JSON：参数 400、冲突 409、密码/损坏/版本 422、其余 500。 */
  private backupError(response: ServerResponse, error: unknown): void {
    if (error instanceof BackupError) {
      this.json(response, error.status, { error: error.message, code: error.code });
      return;
    }
    if (error instanceof SyntaxError) {
      this.json(response, 400, { error: "请求体不是合法的 JSON" });
      return;
    }
    this.json(response, 500, { error: "备份/恢复服务内部错误" });
  }

  private async body(request: IncomingMessage): Promise<Record<string, unknown>> {
    const bytes = await readBody(request, 16 * 1024 * 1024);
    const text = bytes.toString("utf8").trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("请求体应为 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const value = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
