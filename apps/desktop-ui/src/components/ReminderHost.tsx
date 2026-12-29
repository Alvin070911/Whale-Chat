import { useEffect, useState } from "react";
import { api } from "../api";
import type { CalendarDueBatch, CalendarItem } from "../types";
import { KIND_LABEL, formatDateCN, itemTimeLabel, todayStr } from "../calendar-util";
import { CloseIcon, SettingsNotify } from "../Icons";

/**
 * 全局提醒弹窗：跨 tab 覆盖在最上层。
 * 监听由 App 的 SSE 统一收 calendar-due，按批次排队；当前批次处理完自动显示下一批。
 * 「知道了」= 完成；「稍后 5/10 分钟」= snooze；右上「关闭」只收起弹窗，不完成，条仍留在日历。
 */
export default function ReminderHost({
  batches,
  enabled = true,
  onDismissBatch,
  onRemoveItems,
  onToast,
  onChanged,
}: {
  batches: CalendarDueBatch[];
  /** 设置里的「应用内提醒弹窗」；关掉后不渲染覆盖层（批次仍留在队列里，重新打开后生效） */
  enabled?: boolean;
  onDismissBatch: (batchId: string) => void;
  onRemoveItems: (batchId: string, itemIds: string[]) => void;
  onToast: (text: string) => void;
  onChanged: () => void;
}) {
  const batch = batches[0] ?? null;
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [allBusy, setAllBusy] = useState(false);

  // 换了一批就清掉上一批的忙碌状态
  useEffect(() => {
    setBusy({});
    setAllBusy(false);
  }, [batch?.batchId]);

  // Esc 只关弹窗，不完成提醒
  useEffect(() => {
    if (!batch || !enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !allBusy) onDismissBatch(batch.batchId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [batch, enabled, allBusy, onDismissBatch]);

  // 关掉「应用内提醒弹窗」时只靠系统通知/聊天提醒：不显示覆盖层；队列保留在 App，重新打开后生效
  if (!enabled || !batch) return null;

  const today = todayStr();
  const missed = batch.missed;

  const acknowledge = async (item: CalendarItem) => {
    if (busy[item.id] || allBusy) return;
    setBusy((current) => ({ ...current, [item.id]: true }));
    try {
      await api.completeCalendarItem(item.id, true);
      onRemoveItems(batch.batchId, [item.id]);
      onChanged();
    } catch (error) {
      onToast("操作失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
    }
  };

  const snooze = async (item: CalendarItem, minutes: number) => {
    if (busy[item.id] || allBusy) return;
    setBusy((current) => ({ ...current, [item.id]: true }));
    try {
      await api.snoozeCalendarItem(item.id, minutes);
      onRemoveItems(batch.batchId, [item.id]);
      onChanged();
      onToast("好的，" + minutes + " 分钟后再提醒你");
    } catch (error) {
      onToast("稍后提醒失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
    }
  };

  const acknowledgeAll = async () => {
    if (allBusy) return;
    setAllBusy(true);
    const doneIds: string[] = [];
    let failed = 0;
    for (const item of batch.items) {
      try {
        await api.completeCalendarItem(item.id, true);
        doneIds.push(item.id);
      } catch {
        failed += 1;
      }
    }
    if (doneIds.length > 0) {
      onRemoveItems(batch.batchId, doneIds);
      onChanged();
    }
    if (failed > 0) onToast("有 " + failed + " 条没处理成功，稍后再试");
    setAllBusy(false);
  };

  return (
    <div className="reminder-backdrop">
      <div
        className={"reminder-card" + (missed ? " missed" : "")}
        role="dialog"
        aria-modal="true"
        aria-label={missed ? "错过的提醒" : "提醒"}
      >
        <div className="reminder-head">
          <div className="reminder-badge">
            <SettingsNotify size={19} />
          </div>
          <div className="reminder-head-text">
            <div className="reminder-title">{missed ? "错过的提醒" : "提醒"}</div>
            <div className="reminder-sub">
              {missed
                ? "这些提醒在鲸聊没开着的时候错过了"
                : "到点了，看一下；处理完点「知道了」，或者稍后再提醒"}
            </div>
          </div>
          <button
            className="btn reminder-close"
            title="关闭弹窗（不会完成提醒，仍留在日历里）"
            aria-label="关闭提醒弹窗"
            disabled={allBusy}
            onClick={() => onDismissBatch(batch.batchId)}
          >
            <CloseIcon size={13} />
            关闭
          </button>
        </div>

        <div className="reminder-list">
          {batch.items.map((item) => {
            const itemBusy = !!busy[item.id] || allBusy;
            const time = itemTimeLabel(item);
            const dateText = missed || item.date !== today ? formatDateCN(item.date ?? today) : "";
            return (
              <div className={"reminder-item kind-" + item.kind} key={item.id}>
                <div className="reminder-item-main">
                  <div className="reminder-item-head">
                    <span className={"cal-kind " + item.kind}>{KIND_LABEL[item.kind]}</span>
                    <span className="reminder-item-title">{item.title}</span>
                  </div>
                  <div className="reminder-item-meta">
                    {dateText && <span>{dateText}</span>}
                    {time && <span>{time}</span>}
                    {item.note && (
                      <span className="reminder-item-note">
                        {item.note.length > 60 ? item.note.slice(0, 60) + "…" : item.note}
                      </span>
                    )}
                  </div>
                </div>
                <div className="reminder-item-actions">
                  <button className="btn primary small" disabled={itemBusy} onClick={() => void acknowledge(item)}>
                    {busy[item.id] ? "处理中…" : "知道了"}
                  </button>
                  <button className="btn small" disabled={itemBusy} onClick={() => void snooze(item, 5)}>
                    稍后 5 分钟
                  </button>
                  <button className="btn small" disabled={itemBusy} onClick={() => void snooze(item, 10)}>
                    稍后 10 分钟
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="reminder-foot">
          <span className="reminder-foot-hint">
            {batches.length > 1
              ? "后面还有 " + (batches.length - 1) + " 批提醒"
              : "关闭弹窗不会完成提醒，仍留在日历里"}
          </span>
          <button className="btn primary" disabled={allBusy} onClick={() => void acknowledgeAll()}>
            {allBusy ? "处理中…" : "全部知道了"}
          </button>
        </div>
      </div>
    </div>
  );
}
