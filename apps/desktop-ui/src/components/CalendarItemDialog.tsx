import { useState } from "react";
import { api } from "../api";
import type {
  CalendarCreateInput,
  CalendarItem,
  CalendarKind,
  CalendarRepeat,
  CalendarScope,
  CalendarUpdateInput,
} from "../types";
import {
  KIND_LABEL,
  REMIND_OPTIONS,
  REPEAT_LABEL,
  formatDateCN,
  isValidDateStr,
  isValidTimeStr,
  todayStr,
} from "../calendar-util";
import { CloseIcon } from "../Icons";

/** 新建/编辑弹窗的状态：由 App 统一持有，左栏/主区/提醒都能打开。 */
export type CalendarEditorState =
  | { mode: "create"; kind: CalendarKind; date: string }
  | { mode: "edit"; item: CalendarItem };

/** 新建/编辑日程、任务、提醒（按 kind 切字段；重复条目可选「仅这一次 / 从这一次起」）。 */
export default function CalendarItemDialog({
  state,
  onClose,
  onSaved,
  onToast,
}: {
  state: CalendarEditorState;
  onClose: () => void;
  /** 保存成功后由 App 关闭弹窗、刷新并提示 */
  onSaved: (message: string) => void;
  onToast: (text: string) => void;
}) {
  const isEdit = state.mode === "edit";
  const item = isEdit ? state.item : null;
  const kind: CalendarKind = item?.kind ?? (state.mode === "create" ? state.kind : "event");

  const [title, setTitle] = useState(item?.title ?? "");
  const [note, setNote] = useState(item?.note ?? "");
  const [undated, setUndated] = useState<boolean>(kind === "task" && item ? item.date === null : false);
  const [date, setDate] = useState(
    item?.date ?? (state.mode === "create" ? state.date : todayStr()),
  );
  const [startTime, setStartTime] = useState(
    item?.startTime ?? (kind === "event" ? "09:00" : kind === "reminder" ? "21:00" : ""),
  );
  const [endTime, setEndTime] = useState(item?.endTime ?? "");
  const [remindBefore, setRemindBefore] = useState<number>(
    item ? item.remindBefore : kind === "reminder" ? 0 : 10,
  );
  const [repeat, setRepeat] = useState<CalendarRepeat>(item?.repeat ?? "none");
  /** 重复条目编辑时：默认只改这一次，避免误改整个系列 */
  const [scope, setScope] = useState<CalendarScope>("single");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSeries = isEdit && !!item && (item.repeat !== "none" || !!item.seriesId);
  /** 只有非重复任务才能改成无日期（重复任务的每次都要有日期） */
  const canUndated = kind === "task" && !isSeries;
  const undatedNow = kind === "task" && undated && canUndated;
  const dateLocked = isSeries && scope === "future";
  const repeatLocked = (isSeries && scope === "single") || undatedNow;

  const changeScope = (next: CalendarScope) => {
    setScope(next);
  };

  const validate = (): string | null => {
    const trimmed = title.trim();
    if (!trimmed) return "标题不能为空";
    if (trimmed.length > 200) return "标题最多 200 字";
    if (note.length > 2000) return "备注最多 2000 字";
    if (!(kind === "task" && undatedNow)) {
      if (!isValidDateStr(date)) return kind === "task" ? "请选择截止日期，或勾选「不设日期」" : "请选择日期";
    }
    if (kind === "event") {
      if (!isValidTimeStr(startTime)) return "请选择开始时间（例如 09:00）";
      if (endTime && !isValidTimeStr(endTime)) return "结束时间格式不对";
      if (endTime && endTime <= startTime) return "结束时间要晚于开始时间";
    } else if (kind === "reminder") {
      if (!isValidTimeStr(startTime)) return "请选择提醒时间（例如 21:00）";
    } else if (!undatedNow && startTime && !isValidTimeStr(startTime)) {
      return "截止时间格式不对";
    }
    return null;
  };

  const createInput = (): CalendarCreateInput => {
    const common = { kind, title: title.trim(), note: note.trim() };
    if (kind === "event") {
      return { ...common, date, startTime, endTime: endTime || null, remindBefore, repeat };
    }
    if (kind === "reminder") {
      return { ...common, date, startTime, endTime: null, remindBefore: 0, repeat };
    }
    if (undatedNow) {
      return { ...common, date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none" };
    }
    return { ...common, date, startTime: startTime || null, endTime: null, remindBefore, repeat };
  };

  /**
   * 编辑只发一个 PATCH（host 会按旧值合并重算 remindAt）：
   * - 重复条目：「仅改这一次」不带 repeat（host 要求 repeat 不变）；「从这一次起」不带 date、可带 repeat。
   * - 非重复条目：普通单次编辑；改成重复时 host 会按 repeat 自动开系列并从锚定日展开（日期可一起改）。
   */
  const buildUpdates = (): CalendarUpdateInput[] => {
    if (!item) return [];
    const base = { id: item.id, title: title.trim(), note: note.trim() };
    const timeFields = (): Partial<CalendarUpdateInput> => {
      if (kind === "event") return { startTime, endTime: endTime || null, remindBefore };
      if (kind === "reminder") return { startTime, endTime: null, remindBefore: 0 };
      if (undatedNow) return { startTime: null, endTime: null, remindBefore: -1 };
      return { startTime: startTime || null, endTime: null, remindBefore };
    };
    const dateFields = (): Partial<CalendarUpdateInput> => (undatedNow ? { date: null } : { date });

    if (!isSeries) {
      return [
        {
          ...base,
          scope: "single",
          ...dateFields(),
          ...timeFields(),
          repeat: undatedNow ? "none" : repeat,
        },
      ];
    }
    if (scope === "single") {
      return [{ ...base, scope: "single", ...dateFields(), ...timeFields() }];
    }
    return [{ ...base, scope: "future", ...timeFields(), repeat }];
  };

  const save = async () => {
    if (busy) return;
    const problem = validate();
    if (problem) {
      setError(problem);
      onToast(problem);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      if (!isEdit) {
        const result = await api.createCalendarItem(createInput());
        onSaved(result.created > 1 ? "已创建，共 " + result.created + " 次重复" : "已创建");
        return;
      }
      let updated = 0;
      for (const patch of buildUpdates()) {
        const result = await api.updateCalendarItem(patch);
        updated += result.updated ?? 0;
      }
      const becameRepeat = !isSeries && repeat !== "none" && !undatedNow;
      onSaved(
        becameRepeat
          ? "已保存，已按「" + REPEAT_LABEL[repeat] + "」重复展开"
          : updated > 1
            ? "已更新 " + updated + " 项"
            : "已保存",
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (!busy) onClose();
  };

  const taskRemindHint =
    kind === "task" && !undatedNow && !startTime && remindBefore >= 0
      ? remindBefore === 0
        ? "没填具体时间时，按当天 09:00 提醒"
        : "没填具体时间时，按当天 09:00 提前 " + remindBefore + " 分钟提醒"
      : "";

  return (
    <div className="backdrop" onClick={close}>
      <div
        className="dialog cal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={(isEdit ? "编辑" : "新建") + KIND_LABEL[kind]}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head">
          <span className={"cal-kind " + kind}>{KIND_LABEL[kind]}</span>
          <div className="dialog-title">{isEdit ? "编辑" + KIND_LABEL[kind] : "新建" + KIND_LABEL[kind]}</div>
          {isEdit && item?.date && <span className="cal-dialog-sub">{formatDateCN(item.date)}</span>}
          <button className="icon-btn" style={{ marginLeft: "auto" }} title="关闭" disabled={busy} onClick={close}>
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="dialog-body">
          {isSeries && (
            <div className="cal-scope-block">
              <div className="cal-scope-title">这是一个重复{KIND_LABEL[kind]}，要改哪一些？</div>
              <div className="cal-scope-opts">
                <button
                  type="button"
                  className={"cal-scope-opt" + (scope === "single" ? " on" : "")}
                  onClick={() => changeScope("single")}
                >
                  <strong>仅改这一次</strong>
                  <em>只改当前这一天；可以改日期、时间和内容，重复方式不变</em>
                </button>
                <button
                  type="button"
                  className={"cal-scope-opt" + (scope === "future" ? " on" : "")}
                  onClick={() => changeScope("future")}
                >
                  <strong>从这一次起（整个重复）</strong>
                  <em>从这一天起往后都改；日期不能变，可以改重复方式</em>
                </button>
              </div>
            </div>
          )}

          <div className="field">
            <label>标题</label>
            <input
              value={title}
              autoFocus
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={
                kind === "event"
                  ? "比如：开会 / 看电影 / 体检"
                  : kind === "task"
                    ? "比如：交报告 / 买牛奶 / 取快递"
                    : "比如：吃药 / 给妈妈打电话 / 抢票"
              }
            />
          </div>

          {kind === "task" && (
            <label className={"cal-check-row" + (canUndated ? "" : " disabled")}>
              <input
                type="checkbox"
                checked={undatedNow}
                disabled={!canUndated || busy}
                onChange={(event) => {
                  const next = event.target.checked;
                  setUndated(next);
                  if (!next && remindBefore < 0) setRemindBefore(10);
                }}
              />
              <span>不设日期（放进左侧「待办」）</span>
              {!canUndated && <em>重复任务不能改成无日期</em>}
            </label>
          )}

          <div className="cal-form-grid">
            {!(kind === "task" && undatedNow) && (
              <div className="field">
                <label>{kind === "task" ? "截止日期" : "日期"}</label>
                <input
                  type="date"
                  value={date}
                  disabled={dateLocked || busy}
                  onChange={(event) => setDate(event.target.value)}
                />
                {dateLocked && <span className="cal-field-hint">「从这一次起」不能改日期；要挪日期请选「仅改这一次」</span>}
              </div>
            )}

            {kind === "event" && (
              <>
                <div className="field">
                  <label>开始时间</label>
                  <input
                    type="time"
                    value={startTime}
                    disabled={busy}
                    onChange={(event) => setStartTime(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label>结束时间（可选）</label>
                  <input
                    type="time"
                    value={endTime}
                    disabled={busy}
                    onChange={(event) => setEndTime(event.target.value)}
                  />
                </div>
              </>
            )}

            {kind === "task" && (
              <div className="field">
                <label>截止时间（可选）</label>
                <input
                  type="time"
                  value={startTime}
                  disabled={undatedNow || busy}
                  onChange={(event) => setStartTime(event.target.value)}
                />
                {taskRemindHint && <span className="cal-field-hint">{taskRemindHint}</span>}
              </div>
            )}

            {kind === "reminder" && (
              <div className="field">
                <label>提醒时间</label>
                <input
                  type="time"
                  value={startTime}
                  disabled={busy}
                  onChange={(event) => setStartTime(event.target.value)}
                />
              </div>
            )}

            {kind !== "reminder" && (
              <div className="field">
                <label>提前提醒</label>
                <select
                  value={remindBefore}
                  disabled={undatedNow || busy}
                  onChange={(event) => setRemindBefore(Number(event.target.value))}
                >
                  {REMIND_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <span className="cal-field-hint">
                  {kind === "event"
                    ? remindBefore === -1
                      ? "到点不提醒"
                      : remindBefore === 0
                        ? "开始的那一刻提醒"
                        : "开始前 " + remindBefore + " 分钟提醒"
                    : remindBefore === -1
                      ? "到点不提醒"
                      : "到截止时间前 " + remindBefore + " 分钟提醒"}
                </span>
              </div>
            )}

            {kind !== "task" || !undatedNow ? (
              <div className="field">
                <label>重复</label>
                <select
                  value={repeat}
                  disabled={repeatLocked || busy}
                  onChange={(event) => setRepeat(event.target.value as CalendarRepeat)}
                >
                  {(Object.keys(REPEAT_LABEL) as CalendarRepeat[]).map((value) => (
                    <option key={value} value={value}>
                      {REPEAT_LABEL[value]}
                    </option>
                  ))}
                </select>
                {isSeries && scope === "single" && (
                  <span className="cal-field-hint">「仅改这一次」不能改重复方式；要改请选「从这一次起」</span>
                )}
                {!isEdit && repeat !== "none" && (
                  <span className="cal-field-hint">从这一天起自动生成；之后可单独改某一次，或从某次起整体改</span>
                )}
              </div>
            ) : null}
          </div>

          <div className="field">
            <label>备注（可选）</label>
            <textarea
              value={note}
              rows={3}
              maxLength={2000}
              disabled={busy}
              onChange={(event) => setNote(event.target.value)}
              placeholder="补充地点、要带的东西、想说的话…"
            />
          </div>

          {kind === "reminder" && (
            <div className="cal-form-tip">提醒不设「提前」：到点就弹提醒，也可以让大肥鱼在聊天里说一声（设置里可选 AI / 固定文案 / 不发）。</div>
          )}
          {kind === "task" && undatedNow && (
            <div className="cal-form-tip">不设日期的任务会放进左侧「待办」，不会到点提醒；之后想设日期可以再编辑。</div>
          )}
          {isEdit && isSeries && scope === "future" && (
            <div className="cal-form-tip">
              保存后，从 {formatDateCN(item?.date ?? date)} 起的重复都会按新的内容更新；把重复改成「不重复」会停掉之后的重复。
            </div>
          )}

          {error && (
            <div className="cal-form-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <div className="dialog-foot">
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void save()}>
            {busy ? "保存中…" : isEdit ? "保存修改" : "创建"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 删除重复条目时选范围：仅这一次 / 从这次起整个重复。 */
export function DeleteScopeDialog({
  title,
  busy,
  onCancel,
  onDelete,
}: {
  title: string;
  busy: boolean;
  onCancel: () => void;
  onDelete: (scope: CalendarScope) => void;
}) {
  return (
    <div
      className="backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className="dialog cal-dialog cal-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="删除重复项"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head">
          <div className="dialog-title">删除重复项</div>
          <button className="icon-btn" style={{ marginLeft: "auto" }} title="关闭" disabled={busy} onClick={onCancel}>
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="dialog-body">
          <div className="cal-delete-text">「{title}」是重复的，要删哪些？</div>
          <div className="cal-delete-opts">
            <button type="button" className="cal-delete-opt" disabled={busy} onClick={() => onDelete("single")}>
              <strong>仅删除这一次</strong>
              <em>只删选中的这一天；其它天照常保留，重复还会继续</em>
            </button>
            <button type="button" className="cal-delete-opt danger" disabled={busy} onClick={() => onDelete("future")}>
              <strong>删除整个重复（从这次起）</strong>
              <em>从这一天起的所有重复都删掉；更早的保留，但不再继续重复</em>
            </button>
          </div>
          <div className="hint" style={{ textAlign: "left" }}>
            删了找不回来；拿不准就点「取消」。
          </div>
        </div>
        <div className="dialog-foot">
          <button className="btn" disabled={busy} onClick={onCancel}>
            {busy ? "删除中…" : "取消"}
          </button>
        </div>
      </div>
    </div>
  );
}
