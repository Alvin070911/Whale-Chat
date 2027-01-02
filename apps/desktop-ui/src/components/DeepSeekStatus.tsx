import type { DeepSeekStatus, DeepSeekStatusState } from "../types";
import {
  DEEPSEEK_STATUS_PAGE_URL,
  deepSeekAnnouncement,
  deepSeekBadgeLabel,
  deepSeekBadgeTitle,
  deepSeekStatusTone,
  normalizeDeepSeekState,
  openDeepSeekStatusPage,
  shouldShowDeepSeekBanner,
} from "../deepseek-status";
import { ChevronRight } from "../Icons";
import operationalSvg from "../assets/deepseek-status/status-operational.svg?raw";
import degradedSvg from "../assets/deepseek-status/status-degraded.svg?raw";
import partialOutageSvg from "../assets/deepseek-status/status-partial-outage.svg?raw";
import fullOutageSvg from "../assets/deepseek-status/status-full-outage.svg?raw";
import maintenanceSvg from "../assets/deepseek-status/status-maintenance.svg?raw";
import unknownSvg from "../assets/deepseek-status/status-unknown.svg?raw";
import refreshSvg from "../assets/deepseek-status/status-refresh.svg?raw";

/** 状态图标源文件在 src/assets/deepseek-status/*.svg（与 Android vector drawable 同几何，由 tools/icons/build_status_icons.py 生成）。 */
const STATUS_SVGS: Record<DeepSeekStatusState, string> = {
  operational: operationalSvg,
  degraded: degradedSvg,
  partial_outage: partialOutageSvg,
  full_outage: fullOutageSvg,
  maintenance: maintenanceSvg,
  unknown: unknownSvg,
};

function SvgGlyph({ html, size }: { html: string; size: number }) {
  return (
    <span
      className="ds-icon"
      style={{ width: size, height: size }}
      aria-hidden="true"
      // 静态仓库内 SVG（非用户输入）；用 ?raw 引入以继承 currentColor，不用 Emoji
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function DeepSeekStatusIcon({ state, size = 13 }: { state: DeepSeekStatusState; size?: number }) {
  return <SvgGlyph html={STATUS_SVGS[normalizeDeepSeekState(state)]} size={size} />;
}

interface DeepSeekStatusProps {
  status: DeepSeekStatus | null;
  refreshing: boolean;
  onRefresh: () => void;
}

/** AI 会话标题旁的状态徽标：点徽标看官方状态页，旁边小按钮手动刷新。 */
export function DeepSeekStatusBadge({ status, refreshing, onRefresh }: DeepSeekStatusProps) {
  const state = normalizeDeepSeekState(status?.state);
  const tone = deepSeekStatusTone(state);
  const label = deepSeekBadgeLabel(status, refreshing);
  return (
    <span className="ds-badge-wrap">
      <button
        type="button"
        className={"ds-badge ds-tone-" + tone}
        onClick={openDeepSeekStatusPage}
        title={deepSeekBadgeTitle(status, refreshing)}
        aria-label={"DeepSeek 服务状态：" + label + "，点击查看官方状态页"}
      >
        <DeepSeekStatusIcon state={state} size={13} />
        <span className="ds-badge-text">{label}</span>
      </button>
      <button
        type="button"
        className={"ds-refresh" + (refreshing ? " is-spinning" : "")}
        onClick={(event) => {
          event.stopPropagation();
          onRefresh();
        }}
        disabled={refreshing}
        title="刷新 DeepSeek 服务状态"
        aria-label="刷新 DeepSeek 服务状态"
      >
        <SvgGlyph html={refreshSvg} size={11} />
      </button>
    </span>
  );
}

/**
 * AI 聊天顶部公告框：仅在官方状态非正常或存在进行中故障/维护时出现；
 * unknown（失败/过期）不显示，避免误导。整条公告可点击打开官方状态页，右侧可手动刷新。
 */
export function DeepSeekStatusBanner({ status, refreshing, onRefresh }: DeepSeekStatusProps) {
  if (!status || !shouldShowDeepSeekBanner(status)) return null;
  const announcement = deepSeekAnnouncement(status);
  if (!announcement) return null;
  const tone = deepSeekStatusTone(announcement.state);
  return (
    <div
      className={"ds-banner ds-tone-" + tone}
      role="link"
      tabIndex={0}
      onClick={openDeepSeekStatusPage}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openDeepSeekStatusPage();
        }
      }}
      title={"点击查看 DeepSeek 官方状态页：" + DEEPSEEK_STATUS_PAGE_URL}
      aria-label={"DeepSeek 服务公告：" + announcement.title + "，点击查看官方状态页"}
    >
      <span className="ds-banner-icon">
        <DeepSeekStatusIcon state={announcement.state} size={18} />
      </span>
      <span className="ds-banner-text">
        <span className="ds-banner-title">{announcement.title}</span>
        {announcement.detail ? <span className="ds-banner-detail">{announcement.detail}</span> : null}
      </span>
      <span className="ds-banner-actions">
        <button
          type="button"
          className="ds-banner-btn"
          disabled={refreshing}
          onClick={(event) => {
            event.stopPropagation();
            onRefresh();
          }}
          title="刷新 DeepSeek 服务状态"
        >
          {refreshing ? "刷新中…" : "刷新"}
        </button>
        <span className="ds-banner-link">
          查看状态页 <ChevronRight size={12} />
        </span>
      </span>
    </div>
  );
}
