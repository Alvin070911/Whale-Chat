import { useEffect, useMemo, useRef, useState } from "react";
import { api, type DiaryEntry } from "../api";
import type { CalendarDayInfo, CalendarItem, CalendarKind, CalendarScope } from "../types";
import {
  FESTIVAL_KIND_LABEL,
  KIND_LABEL,
  extraHolidayName,
  formatDateCN,
  holidayBadge,
  isItemMissed,
  itemBadges,
  itemTimeLabel,
  sortFestivals,
  sortCalendarItems,
  todayStr,
  weekdayCN,
} from "../calendar-util";
import { askConfirm } from "../confirm";
import { BookIcon, CalendarIcon, CheckIcon, PencilIcon, TrashIcon, WhaleLogo } from "../Icons";
import { DiaryCard, DiaryComposer } from "./DiaryBits";
import { DeleteScopeDialog } from "./CalendarItemDialog";

/** 主区「日历」：选中日的当天安排 + 写/看当天日记。 */
export default function CalendarPage({
  date,
  refreshKey,
  onToast,
  onNew,
  onEdit,
  onChanged,
}: {
  date: string;
  refreshKey: number;
  onToast: (text: string) => void;
  onNew: (kind: CalendarKind) => void;
  onEdit: (item: CalendarItem) => void;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<CalendarItem[]>([]);
  const [diaries, setDiaries] = useState<DiaryEntry[]>([]);
  const [dayInfo, setDayInfo] = useState<CalendarDayInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CalendarItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const lastDateRef = useRef<string | null>(null);

  // 日期/刷新变化时重新拉；切日期先清空，避免旧的一天闪一下
  useEffect(() => {
    const switched = lastDateRef.current !== date;
    lastDateRef.current = date;
    if (switched) {
      setItems([]);
      setDiaries([]);
      setDayInfo(null);
      setExpanded(new Set());
      setPreview(null);
      setDeleteTarget(null);
    }
    let cancelled = false;
    setLoadError(false);
    setLoading(true);
    api
      .calendar(date, date)
      .then((data) => {
        if (cancelled) return;
        setItems(data.items.filter((item) => item.date === date));
        setDayInfo(data.days.find((day) => day.date === date) ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    api
      .diariesRange(date, date)
      .then((list) => {
        if (cancelled) return;
        setDiaries(list.filter((entry) => entry.date === date));
      })
      .catch(() => {
        if (!cancelled) setDiaries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [date, refreshKey, retry]);

  const dayItems = useMemo(() => sortCalendarItems(items), [items]);
  const dayDiaries = useMemo(
    () => [...diaries].sort((a, b) => a.createdAt - b.createdAt),
    [diaries],
  );

  const today = todayStr();
  const now = Date.now();
  const isToday = date === today;
  const isFuture = date > today;
  const dayFestivals = sortFestivals(dayInfo?.festivals);
  const restBadge = holidayBadge(dayInfo);
  const extraHoliday = extraHolidayName(dayInfo);

  const toggleDone = async (item: CalendarItem) => {
    if (busyIds.has(item.id)) return;
    const nextDone = !item.done;
    setBusyIds((current) => new Set(current).add(item.id));
    setItems((current) => current.map((one) => (one.id === item.id ? { ...one, done: nextDone } : one)));
    try {
      const result = await api.completeCalendarItem(item.id, nextDone);
      setItems((current) => current.map((one) => (one.id === item.id ? result.item : one)));
      onChanged();
    } catch (error) {
      setItems((current) => current.map((one) => (one.id === item.id ? { ...one, done: item.done } : one)));
      onToast("操作失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  };

  const doDelete = async (item: CalendarItem, scope: CalendarScope) => {
    setDeleting(true);
    try {
      const result = await api.deleteCalendarItem(item.id, scope);
      setItems((current) => current.filter((one) => one.id !== item.id));
      setDeleteTarget(null);
      onChanged();
      onToast(scope === "future" ? "已删除整个重复（共 " + result.removed + " 项）" : "已删除");
    } catch (error) {
      onToast("删除失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setDeleting(false);
    }
  };

  const requestDelete = async (item: CalendarItem) => {
    // 重复条目要选「仅这一次 / 整个重复」；单条先确认一下
    if (item.repeat !== "none" || item.seriesId) {
      setDeleteTarget(item);
      return;
    }
    const okay = await askConfirm("删除「" + item.title + "」？删了就找不回来了。", "删除");
    if (okay) await doDelete(item, "single");
  };

  const removeDiary = async (entry: DiaryEntry) => {
    try {
      await api.removeDiary(entry.id);
      setDiaries((current) => current.filter((one) => one.id !== entry.id));
      onChanged();
    } catch {
      onToast("删不掉，等一下再试");
    }
  };

  const toggleExpand = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="cal-page">
      <div className="cal-head">
        <div className="cal-head-left">
          <div className="cal-head-badge">
            <CalendarIcon size={19} />
          </div>
          <div className="cal-head-text">
            <div className="cal-head-title">
              {formatDateCN(date)}
              <span className="cal-head-week">{weekdayCN(date)}</span>
              {isToday && <span className="cal-today-tag">今天</span>}
              {isFuture && <span className="cal-future-tag">未来</span>}
            </div>
            {(restBadge || dayFestivals.length > 0 || extraHoliday) && (
              <div className="cal-day-tags" aria-label="当天节日与休班">
                {restBadge && (
                  <span className={"cal-holiday-tag " + restBadge.kind} title={restBadge.title}>
                    {restBadge.label}
                  </span>
                )}
                {dayFestivals.map((festival) => (
                  <span
                    key={festival.kind + ":" + festival.name}
                    className={"cal-day-festival kind-" + festival.kind}
                    title={FESTIVAL_KIND_LABEL[festival.kind]}
                  >
                    {festival.name}
                  </span>
                ))}
                {extraHoliday && (
                  <span className="cal-day-holiday-name" title="官方假期安排">
                    {extraHoliday}
                  </span>
                )}
              </div>
            )}
            <div className="cal-head-sub">当天安排、提醒和日记都在这里；点左边月历换一天</div>
          </div>
        </div>
        <div className="cal-head-actions">
          <button
            className="btn cal-refresh-btn"
            title="重新读取当天安排和日记"
            onClick={() => {
              setRetry((value) => value + 1);
              onChanged();
            }}
          >
            刷新
          </button>
          <button className="btn primary cal-new-btn" onClick={() => onNew("event")} title="新建日程">
            + 日程
          </button>
          <button className="btn cal-new-btn" onClick={() => onNew("task")} title="新建任务">
            + 任务
          </button>
          <button className="btn cal-new-btn" onClick={() => onNew("reminder")} title="新建提醒">
            + 提醒
          </button>
        </div>
      </div>

      <div className="cal-body">
      <section className="cal-section">
        <div className="cal-section-head">
          <div className="cal-section-title">
            当天安排
            <span className="cal-count">{dayItems.length}</span>
          </div>
          <div className="cal-section-sub">到点会在应用里弹提醒；重复条目每天/每周/每月自动展开</div>
        </div>
        {loadError ? (
          <div className="cal-empty">
            <div className="cal-empty-icon"><CalendarIcon size={26} /></div>
            <div className="cal-empty-title">当天安排没读出来</div>
            <div className="cal-empty-hint">可能是主机刚好在忙，点一下重试</div>
            <div className="cal-empty-actions">
              <button className="btn" onClick={() => setRetry((value) => value + 1)}>重新加载</button>
            </div>
          </div>
        ) : loading && dayItems.length === 0 ? (
          <div className="cal-loading">正在读取这一天…</div>
        ) : dayItems.length === 0 ? (
          <div className="cal-empty">
            <div className="cal-empty-icon"><CalendarIcon size={27} /></div>
            <div className="cal-empty-title">这一天还没有安排</div>
            <div className="cal-empty-hint">新建日程、任务或提醒；到点会在应用里和聊天里提醒你</div>
            <div className="cal-empty-actions">
              <button className="btn primary" onClick={() => onNew("event")}>+ 新建日程</button>
              <button className="btn" onClick={() => onNew("task")}>+ 任务</button>
              <button className="btn" onClick={() => onNew("reminder")}>+ 提醒</button>
            </div>
          </div>
        ) : (
          <div className="cal-list">
            {dayItems.map((item) => {
              const missed = isItemMissed(item, now, today);
              const badges = itemBadges(item, now, today);
              const time = itemTimeLabel(item);
              const note = item.note ?? "";
              const longNote = note.length > 70 || note.split("\n").length > 2;
              const isExpanded = expanded.has(item.id);
              return (
                <article
                  key={item.id}
                  className={
                    "cal-item" +
                    (item.done ? " done" : "") +
                    " kind-" + item.kind +
                    (missed ? " missed" : "")
                  }
                >
                  <button
                    className={"cal-check" + (item.done ? " on" : "")}
                    title={item.done ? "标记未完成" : "标记完成"}
                    aria-label={(item.done ? "取消完成 " : "完成 ") + item.title}
                    disabled={busyIds.has(item.id)}
                    onClick={() => void toggleDone(item)}
                  >
                    {busyIds.has(item.id) ? <span className="cal-check-busy">…</span> : item.done ? <CheckIcon size={12} /> : null}
                  </button>
                  <div
                    className="cal-item-main"
                    role="button"
                    tabIndex={0}
                    title="点击编辑"
                    onClick={() => onEdit(item)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onEdit(item);
                      }
                    }}
                  >
                    <div className="cal-item-head">
                      <span className={"cal-kind " + item.kind}>{KIND_LABEL[item.kind]}</span>
                      {time && <span className="cal-item-time">{time}</span>}
                      <span className="cal-item-title">{item.title}</span>
                    </div>
                    {note && (
                      <div className="cal-item-note-wrap">
                        <p className={"cal-item-note" + (longNote && !isExpanded ? " clamp" : "")}>{note}</p>
                        {longNote && (
                          <button
                            className="cal-note-toggle"
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleExpand(item.id);
                            }}
                          >
                            {isExpanded ? "收起" : "展开"}
                          </button>
                        )}
                      </div>
                    )}
                    {badges.length > 0 && (
                      <div className="cal-item-meta">
                        {badges.map((badge, index) => (
                          <span key={index} className={"cal-badge " + badge.className}>
                            {badge.whale && <WhaleLogo size={10} />}
                            {badge.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="cal-item-actions">
                    <button
                      className="icon-btn"
                      title="编辑"
                      aria-label={"编辑 " + item.title}
                      onClick={() => onEdit(item)}
                    >
                      <PencilIcon size={14} />
                    </button>
                    <button
                      className="icon-btn cal-del-btn"
                      title="删除"
                      aria-label={"删除 " + item.title}
                      onClick={() => void requestDelete(item)}
                    >
                      <TrashIcon size={14} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="cal-section cal-diary-section">
        <div className="cal-section-head">
          <div className="cal-section-title">
            这一天日记
            <span className="cal-count">{dayDiaries.length}</span>
          </div>
          <div className="cal-section-sub">
            {isFuture ? "还没到这一天，不能写日记；到了那天再来" : "写给自己，也给大肥鱼看；心情、图片、表情包、文件都能带"}
          </div>
        </div>
        <DiaryComposer
          date={date}
          disabled={isFuture}
          onPosted={() => onChanged()}
          onToast={onToast}
        />
        {dayDiaries.length === 0 ? (
          <div className="cal-diary-empty">
            <BookIcon size={26} />
            <div>{isFuture ? "这一天还没到" : "这一天还没有日记"}</div>
            <div className="cal-empty-hint">
              {isFuture ? "先看看安排，到了那天再写" : "写一句、选个心情，或者只记心情也行"}
            </div>
          </div>
        ) : (
          <div className="cal-diary-list">
            {dayDiaries.map((entry) => (
              <DiaryCard
                key={entry.id}
                entry={entry}
                isMine={entry.author === "pc"}
                onDelete={() => void removeDiary(entry)}
                onPreview={(url) => setPreview(url)}
                onToast={onToast}
              />
            ))}
          </div>
        )}
      </section>
      </div>

      {preview && (
        <div className="backdrop" onClick={() => setPreview(null)}>
          <img className="preview-image" src={preview} alt="" onClick={(event) => event.stopPropagation()} />
        </div>
      )}

      {deleteTarget && (
        <DeleteScopeDialog
          title={deleteTarget.title}
          busy={deleting}
          onCancel={() => {
            if (!deleting) setDeleteTarget(null);
          }}
          onDelete={(scope) => void doDelete(deleteTarget, scope)}
        />
      )}
    </div>
  );
}
