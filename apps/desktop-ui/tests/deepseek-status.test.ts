import { describe, expect, it } from "vitest";
import type { DeepSeekStatus } from "../src/types";
import {
  DEEPSEEK_STATUS_LABELS,
  DEEPSEEK_STATUS_TONES,
  deepSeekAnnouncement,
  deepSeekBadgeLabel,
  deepSeekBadgeTitle,
  deepSeekStatusLabel,
  formatDeepSeekClock,
  isDeepSeekNonNormal,
  normalizeDeepSeekState,
  shouldShowDeepSeekBanner,
} from "../src/deepseek-status";

function status(overrides: Partial<DeepSeekStatus> = {}): DeepSeekStatus {
  return {
    state: "operational",
    reportedState: "operational",
    checking: false,
    stale: false,
    checkedAt: 1_800_000_000_000,
    validatedAt: 1_800_000_000_000,
    nextCheckAt: null,
    error: null,
    page: { name: "DeepSeek", url: "https://status.deepseek.com" },
    ongoingIncidents: [],
    inProgressMaintenances: [],
    scheduledMaintenances: [],
    pollAfterSeconds: 30,
    maxStaleSeconds: 120,
    statusPageUrl: "https://status.deepseek.com/",
    ...overrides,
  };
}

describe("DeepSeek 状态映射", () => {
  it("六种状态文案与 issue 约定一致", () => {
    expect(DEEPSEEK_STATUS_LABELS).toEqual({
      operational: "运行正常",
      degraded: "性能下降",
      partial_outage: "部分中断",
      full_outage: "服务中断",
      maintenance: "维护中",
      unknown: "状态未知",
    });
    for (const state of ["operational", "degraded", "partial_outage", "full_outage", "maintenance", "unknown"] as const) {
      expect(deepSeekStatusLabel(state)).toBe(DEEPSEEK_STATUS_LABELS[state]);
    }
    expect(DEEPSEEK_STATUS_TONES).toEqual({
      operational: "ok",
      degraded: "warn",
      partial_outage: "warn",
      full_outage: "danger",
      maintenance: "info",
      unknown: "neutral",
    });
  });

  it("未知/脏数据一律归为 unknown，不伪装正常", () => {
    expect(normalizeDeepSeekState("weird")).toBe("unknown");
    expect(normalizeDeepSeekState(undefined)).toBe("unknown");
    expect(normalizeDeepSeekState(null)).toBe("unknown");
    expect(normalizeDeepSeekState("operational")).toBe("operational");
    expect(isDeepSeekNonNormal("unknown")).toBe(false);
    expect(isDeepSeekNonNormal("operational")).toBe(false);
    for (const state of ["degraded", "partial_outage", "full_outage", "maintenance"] as const) {
      expect(isDeepSeekNonNormal(state)).toBe(true);
    }
  });
});

describe("DeepSeek 徽标文案", () => {
  it("首次加载/刷新/正常态分别给诚实文案", () => {
    expect(deepSeekBadgeLabel(null, false)).toBe("状态检查中…");
    expect(deepSeekBadgeLabel(status({ state: "unknown", reportedState: null, checking: true, validatedAt: null }), false)).toBe("状态检查中…");
    expect(deepSeekBadgeLabel(status({ state: "unknown", reportedState: null, checking: false, validatedAt: null }), false)).toBe("状态未知");
    expect(deepSeekBadgeLabel(status(), true)).toBe("刷新中…");
    expect(deepSeekBadgeLabel(status(), false)).toBe("运行正常");
    // 刷新时保留已知异常态，不闪回正常
    expect(deepSeekBadgeLabel(status({ state: "degraded", reportedState: "degraded" }), true)).toBe("刷新中…");
    // 已有缓存时后台轮询不把“正常”换成“检查中”
    expect(deepSeekBadgeLabel(status({ checking: true }), false)).toBe("运行正常");
  });

  it("悬停提示包含更新时间、过期/错误与点击说明", () => {
    const valid = deepSeekBadgeTitle(status(), false);
    expect(valid).toContain("DeepSeek 服务状态：运行正常");
    expect(valid).toContain("更新于 ");
    expect(valid).toContain("点击查看官方状态页");
    const stale = deepSeekBadgeTitle(status({ state: "unknown", stale: true, error: "DeepSeek 状态请求超时（10 秒）" }), false);
    expect(stale).toContain("状态未知");
    expect(stale).toContain("状态已过期");
    expect(stale).toContain("超时");
  });
});

describe("DeepSeek 公告框", () => {
  it("只有非正常或进行中事件才显示；unknown / 仅计划维护不显示误导公告", () => {
    expect(shouldShowDeepSeekBanner(null)).toBe(false);
    expect(shouldShowDeepSeekBanner(status())).toBe(false);
    expect(shouldShowDeepSeekBanner(status({ state: "degraded", reportedState: "degraded" }))).toBe(true);
    expect(shouldShowDeepSeekBanner(status({ state: "partial_outage", reportedState: "partial_outage" }))).toBe(true);
    expect(shouldShowDeepSeekBanner(status({ state: "full_outage", reportedState: "full_outage" }))).toBe(true);
    expect(shouldShowDeepSeekBanner(status({ state: "maintenance", reportedState: "maintenance" }))).toBe(true);
    // 失败/过期：只显示徽标“状态未知”，绝不显示故障公告
    expect(shouldShowDeepSeekBanner(status({ state: "unknown", reportedState: null }))).toBe(false);
    expect(shouldShowDeepSeekBanner(status({ state: "unknown", reportedState: "full_outage", stale: true }))).toBe(false);
    // 官方 overall 仍是 operational 但存在进行中故障：仍提示
    expect(shouldShowDeepSeekBanner(status({
      ongoingIncidents: [{ id: "i1", title: "API 异常", phase: "investigating", impact: "degraded", updatedAt: "", startsAt: "", url: "", lastUpdate: null, affectedComponents: [] }],
    }))).toBe(true);
    // 仅计划维护：不算异常
    expect(shouldShowDeepSeekBanner(status({
      scheduledMaintenances: [{ id: "m1", title: "计划维护", phase: "scheduled", impact: null, updatedAt: "", startsAt: "", url: "", lastUpdate: null, affectedComponents: [] }],
    }))).toBe(false);
    expect(deepSeekAnnouncement(status({ state: "unknown", reportedState: "full_outage", stale: true }))).toBeNull();
  });

  it("有进行中故障时用事件标题 + 最新进展 + 影响范围", () => {
    const announcement = deepSeekAnnouncement(status({
      state: "degraded",
      reportedState: "degraded",
      validatedAt: new Date(2027, 0, 2, 23, 50).getTime(),
      ongoingIncidents: [{
        id: "i1", title: "DeepSeek API 性能下降", phase: "investigating", impact: "degraded",
        updatedAt: "2027-01-02T15:50:00Z", startsAt: "", url: "",
        lastUpdate: { at: "2027-01-02T15:50:00Z", message: "正在扩容" },
        affectedComponents: ["API 服务", "搜索服务", "文件上传"],
      }],
    }));
    expect(announcement).not.toBeNull();
    expect(announcement!.title).toBe("DeepSeek API 性能下降");
    expect(announcement!.detail).toContain("性能下降");
    expect(announcement!.detail).toContain("正在扩容");
    expect(announcement!.detail).toContain("更新于 23:50");
    expect(announcement!.state).toBe("degraded");
  });

  it("无事件时用状态文案兜底；维护中同样提示", () => {
    const degraded = deepSeekAnnouncement(status({ state: "degraded", reportedState: "degraded" }));
    expect(degraded!.title).toBe("DeepSeek 服务状态：性能下降");
    expect(degraded!.detail).toContain("更新于 ");

    const maintenance = deepSeekAnnouncement(status({
      state: "maintenance",
      reportedState: "maintenance",
      inProgressMaintenances: [{
        id: "m1", title: "数据库升级维护", phase: "in_progress", impact: null, updatedAt: "", startsAt: "", url: "",
        lastUpdate: null, affectedComponents: ["对话服务"],
      }],
    }));
    expect(maintenance!.title).toBe("数据库升级维护");
    expect(maintenance!.detail).toContain("维护中");
    expect(maintenance!.detail).toContain("影响：对话服务");
  });
});

describe("时间格式", () => {
  it("按本机时区显示 HH:mm；空值返回空串", () => {
    expect(formatDeepSeekClock(new Date(2027, 0, 2, 9, 5).getTime())).toBe("09:05");
    expect(formatDeepSeekClock(new Date(2027, 0, 2, 23, 59).getTime())).toBe("23:59");
    expect(formatDeepSeekClock(null)).toBe("");
    expect(formatDeepSeekClock(undefined)).toBe("");
    expect(formatDeepSeekClock(Number.NaN)).toBe("");
  });
});
