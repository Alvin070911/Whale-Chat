import type { DeepSeekStatus, DeepSeekStatusState } from "./types";

/** DeepSeek 官方状态页（点击徽标 / 公告框打开）。 */
export const DEEPSEEK_STATUS_PAGE_URL = "https://status.deepseek.com/";

/** 与 issue 约定一致的状态文案。 */
export const DEEPSEEK_STATUS_LABELS: Record<DeepSeekStatusState, string> = {
  operational: "运行正常",
  degraded: "性能下降",
  partial_outage: "部分中断",
  full_outage: "服务中断",
  maintenance: "维护中",
  unknown: "状态未知",
};

export type DeepSeekTone = "ok" | "warn" | "danger" | "info" | "neutral";

export const DEEPSEEK_STATUS_TONES: Record<DeepSeekStatusState, DeepSeekTone> = {
  operational: "ok",
  degraded: "warn",
  partial_outage: "warn",
  full_outage: "danger",
  maintenance: "info",
  unknown: "neutral",
};

const KNOWN_STATES: DeepSeekStatusState[] = [
  "operational",
  "degraded",
  "partial_outage",
  "full_outage",
  "maintenance",
  "unknown",
];

export function normalizeDeepSeekState(value: unknown): DeepSeekStatusState {
  return typeof value === "string" && (KNOWN_STATES as string[]).includes(value)
    ? (value as DeepSeekStatusState)
    : "unknown";
}

export function deepSeekStatusLabel(state: DeepSeekStatusState): string {
  return DEEPSEEK_STATUS_LABELS[normalizeDeepSeekState(state)];
}

export function deepSeekStatusTone(state: DeepSeekStatusState): DeepSeekTone {
  return DEEPSEEK_STATUS_TONES[normalizeDeepSeekState(state)];
}

/** 非正常（需要公告）的状态；unknown 不算故障，不能拿来吓用户。 */
export function isDeepSeekNonNormal(state: DeepSeekStatusState): boolean {
  return state === "degraded" || state === "partial_outage" || state === "full_outage" || state === "maintenance";
}

export function formatDeepSeekClock(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return pad(date.getHours()) + ":" + pad(date.getMinutes());
}

/** 徽标里的短文案：首次加载 / 手动刷新 / 正常状态文案。 */
export function deepSeekBadgeLabel(status: DeepSeekStatus | null, refreshing: boolean): string {
  if (refreshing) return "刷新中…";
  if (!status) return "状态检查中…";
  if (status.checking && status.validatedAt === null) return "状态检查中…";
  return deepSeekStatusLabel(normalizeDeepSeekState(status.state));
}

export function deepSeekBadgeTitle(status: DeepSeekStatus | null, refreshing: boolean): string {
  const parts: string[] = ["DeepSeek 服务状态：" + deepSeekBadgeLabel(status, refreshing)];
  if (status?.validatedAt != null) parts.push("更新于 " + formatDeepSeekClock(status.validatedAt));
  if (status?.stale) parts.push("状态已过期，可能不是最新");
  if (status?.error) parts.push(status.error);
  parts.push("点击查看官方状态页");
  return parts.join("；");
}

/**
 * 公告框只在有明确异常/进行中事件时出现：
 * - 官方状态非 operational；或存在进行中的故障 / 维护（即使 overall 仍写 operational）；
 * - unknown（失败/过期）不显示故障公告，避免误导；只在徽标里显示“状态未知”。
 */
export function shouldShowDeepSeekBanner(status: DeepSeekStatus | null): boolean {
  if (!status) return false;
  if (status.state === "unknown") return false;
  return (
    isDeepSeekNonNormal(normalizeDeepSeekState(status.state)) ||
    status.ongoingIncidents.length > 0 ||
    status.inProgressMaintenances.length > 0
  );
}

export interface DeepSeekAnnouncement {
  state: DeepSeekStatusState;
  stateLabel: string;
  title: string;
  detail: string;
}

export function deepSeekAnnouncement(status: DeepSeekStatus): DeepSeekAnnouncement | null {
  if (!shouldShowDeepSeekBanner(status)) return null;
  const state = normalizeDeepSeekState(status.state);
  const stateLabel = deepSeekStatusLabel(state);
  const event = status.ongoingIncidents[0] ?? status.inProgressMaintenances[0] ?? null;
  const title = event?.title?.trim() || "DeepSeek 服务状态：" + stateLabel;
  const details: string[] = [];
  if (event) details.push(stateLabel);
  const message = event?.lastUpdate?.message?.trim();
  if (message) details.push(message);
  else if (event?.affectedComponents?.length) details.push("影响：" + event.affectedComponents.slice(0, 2).join("、"));
  const extraIncidents = status.ongoingIncidents.length + status.inProgressMaintenances.length - 1;
  if (extraIncidents > 0) details.push("另有 " + extraIncidents + " 个进行中的事件");
  if (status.validatedAt != null) details.push("更新于 " + formatDeepSeekClock(status.validatedAt));
  return { state, stateLabel, title, detail: details.join(" · ") };
}

/** 打开官方状态页：Electron 走主进程 openExternal（仅 https），浏览器回退 window.open。 */
export function openDeepSeekStatusPage(): void {
  try {
    if (typeof window !== "undefined" && window.whale?.openExternal) {
      void window.whale.openExternal(DEEPSEEK_STATUS_PAGE_URL).catch(() => undefined);
      return;
    }
    if (typeof window !== "undefined") window.open(DEEPSEEK_STATUS_PAGE_URL, "_blank", "noopener,noreferrer");
  } catch {
    // 打不开状态页不能影响聊天
  }
}
