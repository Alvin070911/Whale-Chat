import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEEPSEEK_STATUS_PAGE_URL,
  DeepSeekStatusService,
  normalizeDeepSeekSummary,
} from "../src/deepseek-status.js";

const BASE_NOW = Date.UTC(2027, 0, 2, 12, 0, 0);

function summary(status = "operational", extra: Record<string, unknown> = {}) {
  return {
    schema_version: "1.0",
    // 线上实测 generated_at 可能停留在旧时间：新鲜度绝对不能靠它。
    generated_at: "2026-12-01T07:19:40Z",
    poll_after_seconds: 30,
    max_stale_seconds: 120,
    page: { name: "DeepSeek", url: "https://status.deepseek.com" },
    overall: { status },
    ongoing_incidents: [],
    in_progress_maintenances: [],
    scheduled_maintenances: [],
    ...extra,
  };
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function validatedHeader(ms: number): Record<string, string> {
  return { "x-status-validated-at": new Date(ms).toISOString() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("DeepSeek 状态数据归一化", () => {
  it("映射官方五种状态；整体状态非法时返回 null", () => {
    for (const state of ["operational", "degraded", "partial_outage", "full_outage", "maintenance"]) {
      expect(normalizeDeepSeekSummary(summary(state))?.overallStatus).toBe(state);
    }
    expect(normalizeDeepSeekSummary(summary("weird"))).toBeNull();
    expect(normalizeDeepSeekSummary({})).toBeNull();
    expect(normalizeDeepSeekSummary(null)).toBeNull();
    expect(normalizeDeepSeekSummary({ overall: { status: "operational" } })).toMatchObject({
      overallStatus: "operational",
      pollAfterSeconds: 30,
      maxStaleSeconds: 120,
      page: { name: "DeepSeek", url: DEEPSEEK_STATUS_PAGE_URL },
    });
  });

  it("归一化故障/维护事件，跳过没有标题的脏数据", () => {
    const normalized = normalizeDeepSeekSummary(summary("degraded", {
      ongoing_incidents: [
        {
          id: "inc-1",
          title: "API 性能下降",
          phase: "investigating",
          impact: "degraded",
          updated_at: "2027-01-02T11:55:00Z",
          last_update: { at: "2027-01-02T11:55:00Z", message: "正在排查" },
          affected_components: [{ name: "API 服务" }, { name: "" }, "bad"],
        },
        { id: "inc-2", phase: "monitoring" },
      ],
      in_progress_maintenances: [
        { id: "m-1", title: "计划维护", phase: "in_progress", updated_at: "2027-01-02T11:00:00Z", starts_at: "2027-01-02T10:00:00Z" },
      ],
      scheduled_maintenances: [{ id: "m-2", title: "下周维护", starts_at: "2027-01-09T10:00:00Z" }],
    }))!;
    expect(normalized.ongoingIncidents).toHaveLength(1);
    expect(normalized.ongoingIncidents[0]).toMatchObject({
      id: "inc-1",
      title: "API 性能下降",
      phase: "investigating",
      impact: "degraded",
      lastUpdate: { at: "2027-01-02T11:55:00Z", message: "正在排查" },
      affectedComponents: ["API 服务"],
    });
    expect(normalized.inProgressMaintenances[0]).toMatchObject({ id: "m-1", title: "计划维护", impact: null });
    expect(normalized.scheduledMaintenances[0]).toMatchObject({ id: "m-2", title: "下周维护" });
  });
});

describe("DeepSeekStatusService", () => {
  it("首次刷新：用 X-Status-Validated-At 作为新鲜度，不依赖 generated_at", async () => {
    const now = BASE_NOW;
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
      return jsonResponse(summary("operational", {
        ongoing_incidents: [{ id: "i1", title: "旧故障不应展示", impact: "degraded", updated_at: "2026-12-01T00:00:00Z" }],
      }), { etag: '"etag-1"', ...validatedHeader(now - 5_000) });
    }) as typeof fetch;
    const changes: string[] = [];
    const service = new DeepSeekStatusService({
      fetchImpl,
      now: () => now,
      random: () => 0.5,
      onChange: (status) => changes.push(status.state + ":" + (status.checking ? "checking" : "idle")),
    });
    try {
      const view = await service.refresh();
      expect(view.state).toBe("operational");
      expect(view.stale).toBe(false);
      expect(view.validatedAt).toBe(now - 5_000);
      expect(view.checkedAt).toBe(now);
      expect(view.error).toBeNull();
      expect(view.page).toEqual({ name: "DeepSeek", url: "https://status.deepseek.com" });
      expect(view.statusPageUrl).toBe(DEEPSEEK_STATUS_PAGE_URL);
      expect(view.ongoingIncidents.map((item) => item.title)).toEqual(["旧故障不应展示"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("https://status.deepseek.com/api/widget/v1/summary.json?lang=zh");
      expect(calls[0]!.headers["if-none-match"]).toBeUndefined();
      expect(changes[0]).toBe("unknown:checking");
      expect(changes[changes.length - 1]).toBe("operational:idle");
    } finally {
      service.stop();
    }
  });

  it("ETag + 304 沿用缓存并刷新校验时间；手动刷新强制不带 If-None-Match", async () => {
    let now = BASE_NOW;
    let call = 0;
    const headersSeen: Array<Record<string, string>> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      headersSeen.push({ ...(init?.headers as Record<string, string>) });
      if (call === 1) {
        return jsonResponse(summary("operational"), { etag: '"etag-1"', ...validatedHeader(now) });
      }
      if (call === 2) {
        return new Response(null, { status: 304, headers: { etag: '"etag-1"', ...validatedHeader(now - 1_000) } });
      }
      return jsonResponse(summary("degraded"), { etag: '"etag-2"', ...validatedHeader(now) });
    }) as typeof fetch;
    const service = new DeepSeekStatusService({ fetchImpl, now: () => now, random: () => 0.5 });
    try {
      await service.refresh();
      now += 20_000;
      const after304 = await service.refresh();
      expect(after304.state).toBe("operational");
      expect(after304.validatedAt).toBe(now - 1_000);
      expect(after304.checkedAt).toBe(now);
      expect(after304.error).toBeNull();
      expect(headersSeen[1]!["if-none-match"]).toBe('"etag-1"');

      now += 5_000;
      const forced = await service.refresh({ force: true });
      expect(forced.state).toBe("degraded");
      expect(headersSeen[2]!["if-none-match"]).toBeUndefined();
      expect(forced.validatedAt).toBe(now);
    } finally {
      service.stop();
    }
  });

  it("响应头校验时间过旧（超过 max_stale_seconds）→ unknown，旧事件不展示", async () => {
    const now = BASE_NOW;
    const fetchImpl = (async () =>
      jsonResponse(summary("degraded", {
        ongoing_incidents: [{ id: "i1", title: "旧故障", impact: "degraded", updated_at: "2026-12-01T00:00:00Z" }],
      }), validatedHeader(now - 200_000))) as typeof fetch;
    const service = new DeepSeekStatusService({ fetchImpl, now: () => now, random: () => 0.5 });
    try {
      const view = await service.refresh();
      expect(view.state).toBe("unknown");
      expect(view.stale).toBe(true);
      expect(view.reportedState).toBe("degraded");
      expect(view.ongoingIncidents).toEqual([]);
      expect(view.error).toBeNull();
    } finally {
      service.stop();
    }
  });

  it("请求失败：新鲜度窗口内保留上次已校验状态，过期后变 unknown；不把失败伪装成正常", async () => {
    let now = BASE_NOW;
    let fail = false;
    const fetchImpl = (async () => {
      if (fail) throw new TypeError("fetch failed");
      return jsonResponse(summary("operational"), validatedHeader(now));
    }) as typeof fetch;
    const service = new DeepSeekStatusService({ fetchImpl, now: () => now, random: () => 0.5 });
    try {
      const ok = await service.refresh();
      expect(ok.state).toBe("operational");
      expect(ok.validatedAt).toBe(now);

      fail = true;
      now += 5_000;
      const failedWithinWindow = await service.refresh();
      expect(failedWithinWindow.error).toContain("无法连接 DeepSeek 状态页");
      expect(failedWithinWindow.state).toBe("operational");
      expect(failedWithinWindow.stale).toBe(false);
      expect(failedWithinWindow.checkedAt).toBe(now);

      now += 116_000; // 距上次成功校验 121s，超过 max_stale_seconds=120
      const expired = service.getStatus();
      expect(expired.state).toBe("unknown");
      expect(expired.stale).toBe(true);
      expect(expired.reportedState).toBe("operational");
      expect(expired.error).toContain("无法连接 DeepSeek 状态页");
    } finally {
      service.stop();
    }
  });

  it("请求超时 → 限时返回 unknown（不挂住调用方）", async () => {
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as typeof fetch;
    const service = new DeepSeekStatusService({ fetchImpl, timeoutMs: 15, pollMinMs: 5_000, random: () => 0.5 });
    try {
      const startedAt = Date.now();
      const view = await service.refresh();
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(view.state).toBe("unknown");
      expect(view.stale).toBe(false);
      expect(view.reportedState).toBeNull();
      expect(view.error).toContain("超时");
    } finally {
      service.stop();
    }
  });

  it("HTTP 错误 / 非法 JSON / 非法结构都按失败兜底并保留错误信息", async () => {
    const responses: Array<() => Response> = [
      () => new Response("nope", { status: 503 }),
      () => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
      () => jsonResponse({ overall: { status: "something-new" } }),
    ];
    let index = 0;
    const fetchImpl = (async () => responses[index++]!()) as typeof fetch;
    const service = new DeepSeekStatusService({ fetchImpl, now: () => BASE_NOW, random: () => 0.5 });
    try {
      const httpError = await service.refresh();
      expect(httpError.state).toBe("unknown");
      expect(httpError.error).toContain("HTTP 503");

      const badJson = await service.refresh();
      expect(badJson.state).toBe("unknown");
      expect(badJson.error).toContain("不是合法 JSON");

      const badShape = await service.refresh();
      expect(badShape.state).toBe("unknown");
      expect(badShape.error).toContain("格式无法识别");
    } finally {
      service.stop();
    }
  });

  it("轮询：失败 5s 起步指数退避，成功后按 poll_after_seconds 轮询；stop 后不再请求", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls <= 3) throw new TypeError("fetch failed");
      return jsonResponse(summary("operational"), validatedHeader(Date.now()));
    }) as typeof fetch;
    const service = new DeepSeekStatusService({
      fetchImpl,
      now: () => Date.now(),
      random: () => 0.5,
      pollMinMs: 5_000,
      pollMaxMs: 300_000,
    });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      expect(service.getStatus().nextCheckAt).toBe(BASE_NOW + 5_000);

      // 第 1 次失败后 5s 重试（第 2 次仍失败），再过 10s（第 3 次仍失败），再过 20s（第 4 次成功）
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(4);
      expect(service.getStatus()).toMatchObject({ state: "operational", error: null });

      // 成功之后按 poll_after_seconds=30 轮询
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(5);

      service.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toBe(5);
    } finally {
      service.stop();
    }
  });

  it("成功校验后跨过 max_stale_seconds 会主动通知未知态", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(summary("operational"), validatedHeader(Date.now()));
      return new Response("nope", { status: 503 });
    }) as typeof fetch;
    const states: string[] = [];
    const service = new DeepSeekStatusService({
      fetchImpl,
      now: () => Date.now(),
      random: () => 0.5,
      onChange: (status) => states.push(status.state + (status.stale ? ":stale" : "")),
    });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(states[states.length - 1]).toBe("operational");
      // 30s 后轮询失败，但距上次成功校验仅 30s，仍在 120s 新鲜度窗口内：保留 operational
      await vi.advanceTimersByTimeAsync(30_000);
      expect(service.getStatus().state).toBe("operational");
      expect(service.getStatus().error).toContain("HTTP 503");
      // 到 120s 新鲜度窗口过期：即使随后没有新响应，也要主动变成 unknown:stale
      await vi.advanceTimersByTimeAsync(95_000);
      expect(service.getStatus().state).toBe("unknown");
      expect(service.getStatus().stale).toBe(true);
      expect(states[states.length - 1]).toBe("unknown:stale");
    } finally {
      service.stop();
    }
  });
});
