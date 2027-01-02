/**
 * DeepSeek 官方服务状态。
 *
 * 数据源是 status.deepseek.com 的公开 widget 接口（FlashDuty 状态页）：
 *   GET https://status.deepseek.com/api/widget/v1/summary.json?lang=zh
 * 不需要密钥；返回 overall.status（operational / degraded / partial_outage / full_outage /
 * maintenance）以及进行中的故障、进行中/计划中的维护，并带 ETag 与 X-Status-Validated-At。
 *
 * 约定：
 * - 新鲜度只看响应头 X-Status-Validated-At（回退 Age / 本机时间），不看 generated_at：
 *   线上实测 generated_at 会停留在页面上次变更的时间，而 X-Status-Validated-At 才是本次校验时间。
 * - 没有数据、响应非法、超过 max_stale_seconds 未校验、最近请求失败且缓存已过期 → state=unknown；
 *   不把 unknown 当成 operational，也不拿旧事件当当前故障展示。
 * - 所有网络请求异步、带超时，定时器 unref，不阻塞消息收发或主机启动。
 * - 失败按 5s * 2^(n-1) 退避，最长 300s；成功后按 poll_after_seconds（5..300s，默认 30s）轮询。
 */

export const DEEPSEEK_STATUS_PAGE_URL = "https://status.deepseek.com/";
export const DEEPSEEK_STATUS_API_PATH = "api/widget/v1/summary.json";

const REPORTED_STATES = ["operational", "degraded", "partial_outage", "full_outage", "maintenance"] as const;
export type DeepSeekReportedState = (typeof REPORTED_STATES)[number];
export type DeepSeekStatusState = DeepSeekReportedState | "unknown";

export interface DeepSeekStatusEvent {
  id: string;
  title: string;
  phase: string;
  /** 故障影响级别；维护事件通常没有这个字段 */
  impact: DeepSeekReportedState | null;
  updatedAt: string;
  startsAt: string;
  url: string;
  lastUpdate: { at: string; message: string } | null;
  affectedComponents: string[];
}

export interface DeepSeekStatusPage {
  name: string;
  url: string;
}

/** 下发给桌面（GET /deepseek-status、SSE）与手机（WS deepseek-status 帧）的完整视图。 */
export interface DeepSeekStatusView {
  state: DeepSeekStatusState;
  /** 最近一次成功校验时官方给出的原始状态（缓存过期后仍保留，供提示“上次已知状态”用）。 */
  reportedState: DeepSeekReportedState | null;
  checking: boolean;
  /** 缓存超过 max_stale_seconds 未校验。 */
  stale: boolean;
  /** 最近一次请求开始时间（ms） */
  checkedAt: number | null;
  /** 最近一次成功/304 校验时间（ms，来自 X-Status-Validated-At） */
  validatedAt: number | null;
  nextCheckAt: number | null;
  error: string | null;
  page: DeepSeekStatusPage | null;
  ongoingIncidents: DeepSeekStatusEvent[];
  inProgressMaintenances: DeepSeekStatusEvent[];
  scheduledMaintenances: DeepSeekStatusEvent[];
  pollAfterSeconds: number;
  maxStaleSeconds: number;
  statusPageUrl: string;
}

export interface DeepSeekStatusOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 0..1，用于轮询抖动；测试注入固定值 */
  random?: () => number;
  timeoutMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  onChange?: (status: DeepSeekStatusView) => void;
  log?: (message: string) => void;
}

interface NormalizedSummary {
  overallStatus: DeepSeekReportedState;
  page: DeepSeekStatusPage;
  pollAfterSeconds: number;
  maxStaleSeconds: number;
  ongoingIncidents: DeepSeekStatusEvent[];
  inProgressMaintenances: DeepSeekStatusEvent[];
  scheduledMaintenances: DeepSeekStatusEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReportedState(value: unknown): value is DeepSeekReportedState {
  return typeof value === "string" && (REPORTED_STATES as readonly string[]).includes(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function normalizeDeepSeekEvent(raw: unknown): DeepSeekStatusEvent | null {
  if (!isRecord(raw)) return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return null;
  const lastUpdateRaw = isRecord(raw.last_update) ? raw.last_update : null;
  const lastUpdate =
    lastUpdateRaw && typeof lastUpdateRaw.at === "string" && typeof lastUpdateRaw.message === "string"
      ? { at: lastUpdateRaw.at, message: lastUpdateRaw.message }
      : null;
  const affectedComponents = Array.isArray(raw.affected_components)
    ? raw.affected_components
        .map((item) => (isRecord(item) && typeof item.name === "string" ? item.name.trim() : ""))
        .filter((name): name is string => name.length > 0)
    : [];
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    title,
    phase: typeof raw.phase === "string" ? raw.phase : "",
    impact: isReportedState(raw.impact) ? raw.impact : null,
    updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : "",
    startsAt: typeof raw.starts_at === "string" ? raw.starts_at : "",
    url: typeof raw.url === "string" ? raw.url : "",
    lastUpdate,
    affectedComponents,
  };
}

function normalizeEventList(raw: unknown, limit = 20): DeepSeekStatusEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => normalizeDeepSeekEvent(item))
    .filter((item): item is DeepSeekStatusEvent => item !== null)
    .slice(0, limit);
}

/** 把官方 widget summary 归一化成内部摘要；整体状态缺失/非法时返回 null（按失败处理）。 */
export function normalizeDeepSeekSummary(payload: unknown): NormalizedSummary | null {
  if (!isRecord(payload)) return null;
  const overall = isRecord(payload.overall) ? payload.overall : null;
  if (!overall || !isReportedState(overall.status)) return null;
  const pageRaw = isRecord(payload.page) ? payload.page : null;
  const pageName = typeof pageRaw?.name === "string" && pageRaw.name.trim() ? pageRaw.name.trim() : "DeepSeek";
  const pageUrl = typeof pageRaw?.url === "string" && pageRaw.url.trim() ? pageRaw.url.trim() : DEEPSEEK_STATUS_PAGE_URL;
  return {
    overallStatus: overall.status,
    page: { name: pageName, url: pageUrl },
    pollAfterSeconds: clampInt(payload.poll_after_seconds, 5, 300, 30),
    maxStaleSeconds: clampInt(payload.max_stale_seconds, 1, 3600, 120),
    ongoingIncidents: normalizeEventList(payload.ongoing_incidents),
    inProgressMaintenances: normalizeEventList(payload.in_progress_maintenances),
    scheduledMaintenances: normalizeEventList(payload.scheduled_maintenances),
  };
}

function validationTime(response: Response, now: number): number {
  const explicit = Date.parse(response.headers.get("x-status-validated-at") ?? "");
  if (Number.isFinite(explicit)) return Math.min(explicit, now);
  const age = Number(response.headers.get("age"));
  if (Number.isFinite(age) && age >= 0) return now - age * 1000;
  return now;
}

export class DeepSeekStatusService {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly pollMinMs: number;
  private readonly pollMaxMs: number;
  private readonly onChange?: (status: DeepSeekStatusView) => void;
  private readonly log?: (message: string) => void;
  private readonly userAgent = "WhaleChat/2.1 (+https://github.com/Alvin070911/Whale-Chat)";

  private snapshot: NormalizedSummary | null = null;
  private etag = "";
  private validatedAt: number | null = null;
  private checkedAt: number | null = null;
  private error: string | null = null;
  private failures = 0;
  private checking = false;
  private inFlight: Promise<DeepSeekStatusView> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private controller: AbortController | null = null;
  private nextCheckAt: number | null = null;
  private started = false;
  private stopped = false;
  private lastEmitted = "";

  constructor(options: DeepSeekStatusOptions = {}) {
    const baseHref = (options.baseUrl ?? DEEPSEEK_STATUS_PAGE_URL).replace(/\/+$/, "") + "/";
    const url = new URL(DEEPSEEK_STATUS_API_PATH, baseHref);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("DeepSeek 状态接口必须是 http(s) 地址");
    }
    url.searchParams.set("lang", "zh");
    this.endpoint = url.toString();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    const timeout = Number(options.timeoutMs);
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 10_000;
    const pollMin = Number(options.pollMinMs);
    this.pollMinMs = Number.isFinite(pollMin) && pollMin > 0 ? pollMin : 5_000;
    const pollMax = Number(options.pollMaxMs);
    this.pollMaxMs = Number.isFinite(pollMax) && pollMax > 0 ? pollMax : 300_000;
    this.onChange = options.onChange;
    this.log = options.log;
  }

  /** 首次访问时调用：幂等；立即在后台拉一次并开始轮询。 */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.refresh().catch(() => undefined);
  }

  /** 停止轮询并终止进行中的请求（主机退出时调用）。 */
  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.timer = null;
    this.staleTimer = null;
    this.nextCheckAt = null;
    this.controller?.abort();
    this.controller = null;
  }

  /** 当前视图（只读，不发请求）。 */
  getStatus(): DeepSeekStatusView {
    return this.view();
  }

  /** 拉一次；force=true 时不带 If-None-Match（手动刷新）。并发调用复用同一个请求。 */
  refresh(options: { force?: boolean } = {}): Promise<DeepSeekStatusView> {
    if (this.stopped) return Promise.resolve(this.view());
    this.started = true;
    if (this.inFlight) return this.inFlight;
    const force = options.force === true;
    this.checking = true;
    this.checkedAt = this.now();
    this.nextCheckAt = null;
    this.emit();
    const run = this.perform(force).finally(() => {
      this.checking = false;
      this.inFlight = null;
      this.emit();
    });
    this.inFlight = run;
    return run;
  }

  private async perform(force: boolean): Promise<DeepSeekStatusView> {
    const controller = new AbortController();
    this.controller = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timeout.unref?.();
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        "user-agent": this.userAgent,
      };
      if (!force && this.etag && this.snapshot) headers["if-none-match"] = this.etag;
      const response = await this.fetchImpl(this.endpoint, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: controller.signal,
      });
      if (this.stopped) return this.view();
      if (response.status === 304) {
        if (!this.snapshot) throw new Error("DeepSeek 状态接口返回 304，但主机还没有缓存");
        this.validatedAt = validationTime(response, this.now());
        this.failures = 0;
        this.error = null;
        this.scheduleStaleCheck();
        this.scheduleNext(this.pollDelayFrom(this.snapshot));
        this.emit();
        return this.view();
      }
      if (!response.ok) throw new Error("DeepSeek 状态接口返回 HTTP " + response.status);
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new Error("DeepSeek 状态接口返回的不是合法 JSON");
      }
      if (this.stopped) return this.view();
      const summary = normalizeDeepSeekSummary(payload);
      if (!summary) throw new Error("DeepSeek 状态接口返回的数据格式无法识别");
      this.snapshot = summary;
      this.etag = response.headers.get("etag") ?? "";
      this.validatedAt = validationTime(response, this.now());
      this.failures = 0;
      this.error = null;
      this.scheduleStaleCheck();
      this.scheduleNext(this.pollDelayFrom(summary));
      this.emit();
      return this.view();
    } catch (error) {
      if (this.stopped) return this.view();
      this.failures += 1;
      this.error = this.describeError(error, timedOut);
      this.log?.(this.error);
      // 失败按 5s 起步指数退避（封顶 300s）；缓存是否还能用交给 view() 的新鲜度判断。
      const backoff = Math.min(this.pollMaxMs, this.pollMinMs * 2 ** Math.min(this.failures - 1, 6));
      this.scheduleNext(backoff);
      this.scheduleStaleCheck();
      this.emit();
      return this.view();
    } finally {
      clearTimeout(timeout);
      if (this.controller === controller) this.controller = null;
    }
  }

  private pollDelayFrom(summary: NormalizedSummary): number {
    return Math.max(this.pollMinMs, summary.pollAfterSeconds * 1000);
  }

  private describeError(error: unknown, timedOut: boolean): string {
    if (timedOut || (error instanceof Error && error.name === "AbortError")) {
      return "DeepSeek 状态请求超时（" + Math.max(1, Math.round(this.timeoutMs / 1000)) + " 秒）";
    }
    if (error instanceof Error && error.message) {
      if (error instanceof TypeError) return "无法连接 DeepSeek 状态页：" + error.message;
      return error.message;
    }
    return "无法获取 DeepSeek 服务状态：" + String(error);
  }

  private scheduleNext(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextCheckAt = null;
    if (this.stopped || !this.started) return;
    const jitter = 0.85 + this.random() * 0.3;
    const delay = Math.max(1000, Math.round(delayMs * jitter));
    this.nextCheckAt = this.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().catch(() => undefined);
    }, delay);
    this.timer.unref?.();
  }

  /** 缓存跨过 max_stale_seconds 时主动通知一次，让客户端及时变成 unknown。 */
  private scheduleStaleCheck(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
    if (this.stopped || this.validatedAt === null || !this.snapshot) return;
    const delay = this.validatedAt + this.snapshot.maxStaleSeconds * 1000 - this.now();
    if (delay <= 0) return;
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      this.emit();
    }, delay + 20);
    this.staleTimer.unref?.();
  }

  private view(): DeepSeekStatusView {
    const now = this.now();
    const maxStaleSeconds = this.snapshot?.maxStaleSeconds ?? 120;
    const pollAfterSeconds = this.snapshot?.pollAfterSeconds ?? 30;
    const fresh = this.validatedAt !== null && now - this.validatedAt <= maxStaleSeconds * 1000;
    const usable = fresh && this.snapshot !== null;
    const snapshot = usable ? this.snapshot : null;
    return {
      state: snapshot ? snapshot.overallStatus : "unknown",
      reportedState: this.snapshot?.overallStatus ?? null,
      checking: this.checking,
      stale: this.validatedAt !== null && !fresh,
      checkedAt: this.checkedAt,
      validatedAt: this.validatedAt,
      nextCheckAt: this.nextCheckAt,
      error: this.error,
      page: this.snapshot?.page ?? null,
      ongoingIncidents: snapshot?.ongoingIncidents ?? [],
      inProgressMaintenances: snapshot?.inProgressMaintenances ?? [],
      scheduledMaintenances: snapshot?.scheduledMaintenances ?? [],
      pollAfterSeconds,
      maxStaleSeconds,
      statusPageUrl: DEEPSEEK_STATUS_PAGE_URL,
    };
  }

  private emit(): void {
    if (this.stopped || !this.onChange) return;
    const status = this.view();
    const serialized = JSON.stringify(status);
    if (serialized === this.lastEmitted) return;
    this.lastEmitted = serialized;
    try {
      this.onChange(status);
    } catch (error) {
      this.log?.("状态回调失败：" + (error instanceof Error ? error.message : String(error)));
    }
  }
}
