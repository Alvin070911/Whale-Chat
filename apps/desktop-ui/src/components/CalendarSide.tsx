import { useEffect, useMemo, useState } from "react";
import { api, type DiaryEntry } from "../api";
import type { CalendarDayInfo, CalendarItem } from "../types";
import {
  KIND_LABEL,
  WEEKDAYS,
  addDaysStr,
  buildMonthCells,
  dayInfoSummary,
  daysInMonth,
  formatDateCN,
  holidayBadge,
  isOverdueItem,
  monthLabel,
  monthOf,
  primaryFestival,
  shiftMonth,
  shortDayLabel,
  sortCalendarItems,
  todayStr,
} from "../calendar-util";
import { CalendarIcon, ChevronLeft, ChevronRight, PencilIcon } from "../Icons";

/** 左栏「日历」：月历 + 接下来（错过/7 天内）+ 待办（无日期任务）。 */
export default function CalendarSide({
  selectedDate,
  onSelectDate,
  refreshKey,
  onToast,
  onEdit,
  onChanged,
}: {
  selectedDate: string;
  onSelectDate: (date: string) => void;
  refreshKey: number;
  onToast: (text: string) => void;
  onEdit: (item: CalendarItem) => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState(() => monthOf(selectedDate));
  const [items, setItems] = useState<CalendarItem[]>([]);
  const [undated, setUndated] = useState<CalendarItem[]>([]);
  const [days, setDays] = useState<CalendarDayInfo[]>([]);
  const [diaries, setDiaries] = useState<DiaryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [loadedOnce, setLoadedOnce] = useState(false);

  // 选中日期变了（点日期 / 提醒定位 / 今天）→ 月历跟着切到那个月
  useEffect(() => {
    const next = monthOf(selectedDate);
    setView((current) => (current.year === next.year && current.month === next.month ? current : next));
  }, [selectedDate]);

  const cells = useMemo(() => buildMonthCells(view.year, view.month), [view.year, view.month]);
  const firstDate = cells[0]?.date ?? selectedDate;
  const lastDate = cells[cells.length - 1]?.date ?? selectedDate;

  useEffect(() => {
    let cancelled = false;
    const today = todayStr();
    // 拆成两个请求：月历可见范围（含上下月补位）+ 今天-7 ~ 今天+6。
    // 这样翻到很远的月份时不会把中间几年（每日重复可能几百行）一次拉下来；重叠部分按 id 去重。
    const nearFrom = addDaysStr(today, -7);
    const nearTo = addDaysStr(today, 6);
    setLoading(true);
    setFailed(false);
    Promise.all([
      api.calendar(firstDate, lastDate),
      api
        .calendar(nearFrom, nearTo)
        .catch(() => ({ items: [] as CalendarItem[], undated: [] as CalendarItem[] })),
      api.diariesRange(firstDate, lastDate).catch(() => [] as DiaryEntry[]),
    ])
      .then(([monthData, nearData, diaryList]) => {
        if (cancelled) return;
        const byId = new Map<string, CalendarItem>();
        for (const item of [...monthData.items, ...nearData.items]) byId.set(item.id, item);
        setItems([...byId.values()]);
        const undatedById = new Map<string, CalendarItem>();
        for (const item of [...monthData.undated, ...nearData.undated]) undatedById.set(item.id, item);
        setUndated([...undatedById.values()]);
        setDays(monthData.days ?? []);
        setDiaries(diaryList);
        setLoadedOnce(true);
      })
      .catch(() => {
        if (cancelled) return;
        setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [firstDate, lastDate, refreshKey, retry]);

  const today = todayStr();
  const now = Date.now();

  const chooseDate = (date: string) => {
    const next = monthOf(date);
    setView((current) => (current.year === next.year && current.month === next.month ? current : next));
    onSelectDate(date);
  };

  /** 上下月：保持「几号」，小月自动夹到月末；选中日跟着切过去，主区不会停在别的月。 */
  const moveMonth = (delta: number) => {
    const next = shiftMonth(view.year, view.month, delta);
    setView(next);
    const preferred = Number(selectedDate.slice(8, 10)) || 1;
    const day = Math.min(preferred, daysInMonth(next.year, next.month));
    onSelectDate(next.year + "-" + String(next.month).padStart(2, "0") + "-" + String(day).padStart(2, "0"));
  };

  const diaryDates = useMemo(() => new Set(diaries.map((entry) => entry.date)), [diaries]);
  const dayInfoByDate = useMemo(() => {
    const map = new Map<string, CalendarDayInfo>();
    for (const day of days) {
      if (day && typeof day.date === "string") map.set(day.date, day);
    }
    return map;
  }, [days]);
  const kindsByDate = useMemo(() => {
    const map = new Map<string, Set<CalendarItem["kind"]>>();
    for (const item of items) {
      if (!item.date) continue;
      const set = map.get(item.date) ?? new Set<CalendarItem["kind"]>();
      set.add(item.kind);
      map.set(item.date, set);
    }
    return map;
  }, [items]);

  const sorted = useMemo(() => sortCalendarItems(items), [items]);
  const overdue = useMemo(() => sorted.filter((item) => isOverdueItem(item, now, today)), [sorted, now, today]);
  const upcoming = useMemo(
    () =>
      sorted.filter(
        (item) =>
          !!item.date &&
          item.date >= today &&
          item.date <= addDaysStr(today, 6) &&
          !item.done &&
          !isOverdueItem(item, now, today),
      ),
    [sorted, now, today],
  );
  const nextUp = useMemo(() => [...overdue, ...upcoming], [overdue, upcoming]);
  const todos = useMemo(
    () => sortCalendarItems(undated.filter((item) => item.kind === "task" && !item.done)),
    [undated],
  );

  const completeTodo = async (item: CalendarItem) => {
    if (busyIds.has(item.id)) return;
    setBusyIds((current) => new Set(current).add(item.id));
    try {
      await api.completeCalendarItem(item.id, true);
      setUndated((current) => current.filter((one) => one.id !== item.id));
      onChanged();
      onToast("已完成：" + item.title);
    } catch (error) {
      onToast("完成失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  };

  return (
    <div className="cal-side">
      <div className="cal-side-head">
        <div className="cal-month-nav-group">
          <button className="cal-month-nav" onClick={() => moveMonth(-1)} title="上个月" aria-label="上个月">
            <ChevronLeft size={15} />
          </button>
          <span className="cal-month-label">{monthLabel(view.year, view.month)}</span>
          <button className="cal-month-nav" onClick={() => moveMonth(1)} title="下个月" aria-label="下个月">
            <ChevronRight size={15} />
          </button>
        </div>
        <button className="cal-today-btn" onClick={() => chooseDate(today)} title="回到今天">
          今天
        </button>
      </div>

      <div className="cal-grid cal-weekdays" aria-hidden="true">
        {WEEKDAYS.map((name) => (
          <span className="cal-weekday" key={name}>{name}</span>
        ))}
      </div>
      <div className="cal-grid cal-days" role="grid" aria-label={monthLabel(view.year, view.month) + " 月历"}>
        {cells.map((cell) => {
          const kinds = kindsByDate.get(cell.date);
          const dayInfo = dayInfoByDate.get(cell.date);
          const primary = primaryFestival(dayInfo);
          const primaryCharCount = primary ? Array.from(primary.name).length : 0;
          const badge = holidayBadge(dayInfo);
          const dots: string[] = [];
          if (diaryDates.has(cell.date)) dots.push("diary");
          if (kinds?.has("event")) dots.push("event");
          if (kinds?.has("task")) dots.push("task");
          if (kinds?.has("reminder")) dots.push("reminder");
          const classes = ["cal-cell"];
          if (!cell.inMonth) classes.push("other");
          if (cell.date === today) classes.push("today");
          if (cell.date === selectedDate) classes.push("selected");
          if (primary) classes.push("has-festival");
          if (badge) classes.push("has-holiday");
          const dotsTitle = dots.length
            ? dots.map((d) => ({ diary: "日记", event: "日程", task: "任务", reminder: "提醒" } as Record<string, string>)[d]).join("/")
            : "";
          const daySummary = dayInfoSummary(dayInfo);
          const titleParts = [formatDateCN(cell.date)];
          if (daySummary) titleParts.push(daySummary);
          if (dotsTitle) titleParts.push(dotsTitle);
          return (
            <button
              key={cell.date}
              type="button"
              className={classes.join(" ")}
              onClick={() => chooseDate(cell.date)}
              title={titleParts.join(" · ")}
              aria-pressed={cell.date === selectedDate}
            >
              {badge && <span className={"cal-cell-holiday " + badge.kind} aria-hidden="true">{badge.label}</span>}
              <span className="cal-cell-num">{Number(cell.date.slice(8, 10))}</span>
              {primary && (
                <span
                  className={"cal-cell-festival kind-" + primary.kind + (primaryCharCount > 3 ? " is-long" : "")}
                  aria-hidden="true"
                >
                  {primary.name}
                </span>
              )}
              <span className="cal-dots">
                {dots.slice(0, 3).map((dot) => (
                  <i key={dot} className={"cal-dot " + dot} />
                ))}
              </span>
            </button>
          );
        })}
      </div>
      <div className="cal-legend" aria-hidden="true">
        <span><i className="cal-dot diary" />日记</span>
        <span><i className="cal-dot event" />日程</span>
        <span><i className="cal-dot task" />任务</span>
        <span><i className="cal-dot reminder" />提醒</span>
      </div>

      {failed && (
        <button className="cal-side-retry" onClick={() => setRetry((value) => value + 1)}>
          日历加载失败，点这里重试
        </button>
      )}

      <section className="cal-side-section">
        <div className="cal-side-title">
          <span>接下来</span>
          <em>错过 + 7 天内</em>
        </div>
        {nextUp.length === 0 ? (
          <div className="cal-side-empty">
            {loading && !loadedOnce ? "正在读取…" : "最近 7 天没有错过，接下来 7 天也没有安排"}
          </div>
        ) : (
          <div className="cal-up-list">
            {nextUp.map((item) => {
              const missed = isOverdueItem(item, now, today);
              const date = item.date ?? today;
              return (
                <div key={item.id} className={"cal-up-row" + (missed ? " overdue" : "")}>
                  <button className="cal-up-main" onClick={() => chooseDate(date)} title={"查看 " + formatDateCN(date)}>
                    <span className={"cal-kind-dot " + item.kind} />
                    <span className="cal-up-text">
                      <span className="cal-up-title">{item.title}</span>
                      <span className="cal-up-sub">
                        {missed && <em className="cal-up-missed">已错过</em>}
                        {shortDayLabel(date, today)}
                        {item.startTime ? " · " + item.startTime : ""}
                        {" · " + KIND_LABEL[item.kind]}
                      </span>
                    </span>
                  </button>
                  <button className="icon-btn cal-up-edit" title="编辑" aria-label={"编辑 " + item.title} onClick={() => onEdit(item)}>
                    <PencilIcon size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="cal-side-section">
        <div className="cal-side-title">
          <span>待办</span>
          <em>没有日期的任务</em>
        </div>
        {todos.length === 0 ? (
          <div className="cal-side-empty">没有待办，清清爽爽</div>
        ) : (
          <div className="cal-todo-list">
            {todos.map((item) => (
              <div key={item.id} className="cal-todo-row">
                <button
                  className="cal-check small"
                  title="标记完成"
                  aria-label={"完成 " + item.title}
                  disabled={busyIds.has(item.id)}
                  onClick={() => void completeTodo(item)}
                >
                  {busyIds.has(item.id) ? <span className="cal-check-busy">…</span> : null}
                </button>
                <button className="cal-todo-title" onClick={() => onEdit(item)} title="编辑待办">
                  {item.title}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="cal-side-foot">
        <CalendarIcon size={13} />
        <span>日记并入日历了：点日期看当天安排、节日和日记</span>
      </div>
    </div>
  );
}
