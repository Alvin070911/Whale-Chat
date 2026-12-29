import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { RELATIONSHIP_MAX, RELATIONSHIP_PRESETS } from "../conversation-options";
import { CheckIcon, CloseIcon, SparkIcon } from "../Icons";
import type {
  PersonaQuizAnswer,
  PersonaQuizMeta,
  PersonaQuizMode,
  PersonaQuizQuestion,
  PersonaQuizResult,
} from "../types";
import "../styles/persona-v14.css";

export interface PersonaQuizDialogProps {
  /** 关闭选择题（不写入人格卡） */
  onClose: () => void;
  onToast: (text: string) => void;
  /** 角色名初值：来自新建/本对话设置/全局编辑器的当前名字 */
  name?: string;
  /** 关系初值：匹配预设则预选，否则填入关系题的自定义输入 */
  relationship?: string;
  /** 生成成功：父组件把 markdown 写入人格卡，并可同步返回的 name / relationship */
  onDone: (result: PersonaQuizResult) => void;
}

interface AnswerDraft {
  selected: string[];
  custom: string;
}

type AnswerState = Record<string, AnswerDraft>;

type Step = "intro" | "quiz";

const RELATIONSHIP_QID = "relationship";
const NAME_MAX = 24;
const CUSTOM_MAX = 200;
const EMPTY_ANSWER: AnswerDraft = { selected: [], custom: "" };

/** 关系题的 id 约定是 relationship；同时做个名称兜底，题库微调也不至于预选出错。 */
function isRelationshipQuestion(question: PersonaQuizQuestion, presets: string[]): boolean {
  if (question.id === RELATIONSHIP_QID) return true;
  if (/relationship|relation|关系/i.test(question.id + " " + question.title)) return true;
  const hits = question.options.filter((option) => presets.includes(option.label) || presets.includes(option.id)).length;
  return hits >= 2;
}

function presetsOf(meta: PersonaQuizMeta): string[] {
  return Array.isArray(meta.relationshipPresets) && meta.relationshipPresets.length > 0
    ? meta.relationshipPresets
    : RELATIONSHIP_PRESETS;
}

/** 进入答题前按弹窗里已填的关系预选关系题（不匹配预设就填自定义）。 */
function buildInitialAnswers(meta: PersonaQuizMeta, relationship: string): AnswerState {
  const out: AnswerState = {};
  const rel = (relationship ?? "").trim();
  const presets = presetsOf(meta);
  for (const question of meta.questions) {
    out[question.id] = { selected: [], custom: "" };
    if (!rel || !isRelationshipQuestion(question, presets)) continue;
    const match = question.options.find((option) => option.label === rel || option.id === rel);
    if (match) {
      out[question.id] = { selected: [match.id], custom: "" };
    } else if (question.allowCustom) {
      out[question.id] = { selected: [], custom: rel.slice(0, RELATIONSHIP_MAX) };
    }
  }
  return out;
}

function modeOptions(meta: PersonaQuizMeta | null): { id: PersonaQuizMode; label: string; description: string; count: number }[] {
  if (meta && Array.isArray(meta.modes) && meta.modes.length > 0) {
    return meta.modes.map((item) => ({
      id: item.id,
      label: item.label,
      description: item.description || (item.id === "simple" ? "6 道基础题，快速生成一张可用的人格卡" : "12 道题，把说话习惯和雷区也定下来"),
      count: Number.isFinite(item.count) ? item.count : item.id === "simple" ? 6 : 12,
    }));
  }
  return [
    { id: "simple", label: "简易", description: "6 道基础题，快速生成一张可用的人格卡", count: 6 },
    { id: "detailed", label: "具体", description: "12 道题，把说话习惯和雷区也定下来", count: 12 },
  ];
}

/**
 * 人格选择题：简易 6 题 / 具体 12 题，主机确定性生成人格卡（不调模型）。
 * 先选模式、填名字 → 逐题作答 → POST /persona/quiz → 通过 onDone 回填编辑器。
 */
export default function PersonaQuizDialog({ onClose, onToast, name, relationship, onDone }: PersonaQuizDialogProps) {
  const [meta, setMeta] = useState<PersonaQuizMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("intro");
  const [mode, setMode] = useState<PersonaQuizMode>("simple");
  const [nameInput, setNameInput] = useState((name ?? "").trim());
  const [nameError, setNameError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<AnswerState>({});
  const [showMissing, setShowMissing] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const loadMeta = useCallback(async () => {
    setLoading(true);
    setMetaError(null);
    try {
      const data = await api.personaQuiz();
      if (!data || !Array.isArray(data.questions) || data.questions.length === 0) {
        throw new Error("题库数据不完整，请确认主机版本已支持人格选择题");
      }
      setMeta(data);
      setAnswers((current) => (Object.keys(current).length > 0 ? current : buildInitialAnswers(data, relationship ?? "")));
      setMode((current) => (data.modes?.some((item) => item.id === current) ? current : (data.modes?.[0]?.id ?? "simple")));
    } catch (error) {
      setMetaError(error instanceof Error ? error.message : "读取题库失败");
    } finally {
      setLoading(false);
    }
    // 仅在打开时读一次；重试也用当前初值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [step]);

  // Esc 只关掉最上层的人格题弹窗；生成中不响应
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onClose]);

  const presets = useMemo(() => (meta ? presetsOf(meta) : [...RELATIONSHIP_PRESETS]), [meta]);
  const relQuestionIds = useMemo(() => {
    const set = new Set<string>();
    for (const question of meta?.questions ?? []) {
      if (isRelationshipQuestion(question, presets)) set.add(question.id);
    }
    return set;
  }, [meta, presets]);

  const modes = modeOptions(meta);
  const currentMode = modes.find((item) => item.id === mode) ?? modes[0];

  /** 简易只出 both 题；具体出全部。 */
  const visibleQuestions = useMemo(() => {
    if (!meta) return [];
    if (mode === "detailed") return meta.questions;
    return meta.questions.filter((question) => question.mode !== "detailed");
  }, [meta, mode]);

  const isAnswered = useCallback(
    (question: PersonaQuizQuestion) => {
      const draft = answers[question.id] ?? EMPTY_ANSWER;
      return draft.selected.length > 0 || (!!question.allowCustom && draft.custom.trim().length > 0);
    },
    [answers],
  );

  const missingQuestions = useMemo(
    () => visibleQuestions.filter((question) => !isAnswered(question)),
    [visibleQuestions, isAnswered],
  );
  const answeredCount = visibleQuestions.length - missingQuestions.length;

  const cleanName = nameInput.trim();

  const goQuiz = () => {
    if (!cleanName) {
      setNameError("先给 TA 起个名字吧");
      nameRef.current?.focus();
      return;
    }
    if (cleanName.length > NAME_MAX) {
      setNameError("名字最多 " + NAME_MAX + " 个字");
      nameRef.current?.focus();
      return;
    }
    setNameError(null);
    setSubmitError(null);
    setShowMissing(false);
    setLimitNotice(null);
    setStep("quiz");
  };

  const onNameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      goQuiz();
    }
  };

  const toggleOption = (question: PersonaQuizQuestion, optionId: string) => {
    setSubmitError(null);
    setLimitNotice(null);
    setAnswers((current) => {
      const draft = current[question.id] ?? EMPTY_ANSWER;
      if (question.multi) {
        if (draft.selected.includes(optionId)) {
          return { ...current, [question.id]: { ...draft, selected: draft.selected.filter((id) => id !== optionId) } };
        }
        const max = question.maxSelect && question.maxSelect > 0 ? question.maxSelect : 999;
        if (draft.selected.length >= max) {
          setLimitNotice({ id: question.id, text: "「" + question.title + "」最多选 " + max + " 项，先取消一个再选" });
          return current;
        }
        return { ...current, [question.id]: { ...draft, selected: [...draft.selected, optionId] } };
      }
      const selected = draft.selected.includes(optionId) ? [] : [optionId];
      // 单选题选了预设后清掉自定义，避免提交两个答案
      return { ...current, [question.id]: { selected, custom: selected.length > 0 ? "" : draft.custom } };
    });
  };

  const changeCustom = (question: PersonaQuizQuestion, value: string) => {
    setSubmitError(null);
    setLimitNotice(null);
    setAnswers((current) => {
      const draft = current[question.id] ?? EMPTY_ANSWER;
      const next: AnswerDraft = { ...draft, custom: value };
      // 单选题填了自定义就取消预设（关系题尤其如此：预设或自定义二选一）
      if (!question.multi && value.trim().length > 0 && draft.selected.length > 0) next.selected = [];
      return { ...current, [question.id]: next };
    });
  };

  const submit = async () => {
    if (busy || !meta) return;
    if (!cleanName) {
      setStep("intro");
      setNameError("先给 TA 起个名字吧");
      setTimeout(() => nameRef.current?.focus(), 0);
      return;
    }
    if (cleanName.length > NAME_MAX) {
      setStep("intro");
      setNameError("名字最多 " + NAME_MAX + " 个字");
      return;
    }
    if (missingQuestions.length > 0) {
      setShowMissing(true);
      setSubmitError("还有 " + missingQuestions.length + " 题没选完，补齐后再生成");
      const firstId = missingQuestions[0].id;
      requestAnimationFrame(() => {
        document.getElementById("pq-q-" + firstId)?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
      return;
    }
    setBusy(true);
    setSubmitError(null);
    setShowMissing(false);
    try {
      const payload: Record<string, PersonaQuizAnswer> = {};
      for (const question of visibleQuestions) {
        const draft = answers[question.id] ?? EMPTY_ANSWER;
        const isRel = relQuestionIds.has(question.id);
        const custom = question.allowCustom ? draft.custom.trim() : "";
        const maxCustom = isRel ? RELATIONSHIP_MAX : CUSTOM_MAX;
        if (custom.length > maxCustom) {
          throw new Error("「" + question.title + "」的自定义内容最多 " + maxCustom + " 字");
        }
        const selected = [...draft.selected];
        if (question.maxSelect && selected.length > question.maxSelect) {
          throw new Error("「" + question.title + "」最多选 " + question.maxSelect + " 项");
        }
        if (selected.length === 0 && !custom) {
          throw new Error("「" + question.title + "」还没有选");
        }
        const answer: PersonaQuizAnswer = { selected };
        if (custom) answer.custom = custom;
        payload[question.id] = answer;
      }
      const result = await api.generatePersona({ mode, name: cleanName, answers: payload });
      if (!result || !result.markdown || !result.markdown.trim()) {
        throw new Error("主机返回的人格卡是空的，请稍后重试");
      }
      onDone(result);
      onToast("人格卡已生成并填入，检查后保存");
      onClose();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "生成失败，请稍后再试");
    } finally {
      setBusy(false);
    }
  };

  const requestClose = () => {
    if (busy) return;
    onClose();
  };

  const onBackdrop = () => requestClose();

  const titleText = meta?.title || "人格选择题";

  const body = (() => {
    if (loading && !meta) {
      return (
        <div className="dialog-body pq-body">
          <div className="pq-state">
            <div className="spinner pq-spinner" aria-hidden="true" />
            <div>正在读取人格题库…</div>
          </div>
        </div>
      );
    }
    if (!meta) {
      return (
        <div className="dialog-body pq-body">
          <div className="pq-state">
            <div className="pq-state-title">题库暂时读不到</div>
            <div className="pq-state-msg">{metaError ?? "请稍后重试"}</div>
            <button type="button" className="btn" onClick={() => void loadMeta()}>
              重试
            </button>
          </div>
        </div>
      );
    }
    if (step === "intro") {
      return (
        <div className="dialog-body pq-body">
          <div className="pq-intro-card">
            <div className="pq-intro-icon" aria-hidden="true">
              <SparkIcon size={18} />
            </div>
            <div>
              <div className="pq-intro-text">{meta.intro || "回答几道选择题，就能生成一张完整的人格卡。"}</div>
              <div className="pq-intro-note">
                不用写长文，选一选就行；生成后会自动填进编辑器，还能继续改。名字会写进人格卡，关系在题目里选。
              </div>
            </div>
          </div>

          <div className="field pq-name-field">
            <label htmlFor="pq-name">
              TA 的名字 <span className="pq-req">必填</span>
            </label>
            <div className="pq-name-row">
              <input
                id="pq-name"
                ref={nameRef}
                value={nameInput}
                maxLength={NAME_MAX}
                placeholder="比如：小满、阿澈"
                autoFocus
                onChange={(event) => {
                  setNameInput(event.target.value);
                  if (nameError) setNameError(null);
                }}
                onKeyDown={onNameKeyDown}
              />
              <span className={"pq-count" + (cleanName.length > NAME_MAX ? " over" : "")}>
                {cleanName.length}/{NAME_MAX}
              </span>
            </div>
            {nameError ? (
              <div className="pq-inline-error" role="alert">
                {nameError}
              </div>
            ) : (
              <div className="p14-field-hint">角色名，会写进人格卡；从对话弹窗打开时也会同步回对话名字。</div>
            )}
          </div>

          <div>
            <div className="pq-section-label">选择题长度</div>
            <div className="pq-modes" role="radiogroup" aria-label="选择题长度">
              {modes.map((item) => {
                const on = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={"pq-mode" + (on ? " on" : "")}
                    onClick={() => setMode(item.id)}
                  >
                    <span className="pq-mode-check" aria-hidden="true">
                      {on ? <CheckIcon size={12} /> : null}
                    </span>
                    <span className="pq-mode-head">
                      <span className="pq-mode-label">{item.label}</span>
                      <span className="pq-mode-count">{item.count} 题</span>
                    </span>
                    <span className="pq-mode-desc">{item.description}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p14-note">
            <span>生成过程由主机按你的选择拼装，不会调用 AI 模型；之后还能在编辑器里继续修改，或导入自己的 .md 人格卡。</span>
          </div>
        </div>
      );
    }
    return (
      <div className="dialog-body pq-body" ref={bodyRef}>
        <div className="pq-progress">
          <div className="pq-progress-text">
            <span>
              已答 {answeredCount} / {visibleQuestions.length}
            </span>
            <span>
              {currentMode.label}版 · 共 {visibleQuestions.length} 题
            </span>
          </div>
          <div
            className="pq-progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={visibleQuestions.length}
            aria-valuenow={answeredCount}
            aria-label="答题进度"
          >
            <div
              className="pq-progress-fill"
              style={{ width: (visibleQuestions.length ? Math.round((answeredCount / visibleQuestions.length) * 100) : 0) + "%" }}
            />
          </div>
        </div>

        {submitError ? (
          <div className="pq-error" role="alert">
            {submitError}
          </div>
        ) : null}

        <div className="pq-questions">
          {visibleQuestions.map((question, index) => {
            const draft = answers[question.id] ?? EMPTY_ANSWER;
            const isRel = relQuestionIds.has(question.id);
            const answered = isAnswered(question);
            const missingNow = showMissing && !answered;
            const maxCustom = isRel ? RELATIONSHIP_MAX : CUSTOM_MAX;
            const customPlaceholder =
              question.customPlaceholder ||
              (isRel ? "或者自己写你们的关系（≤12 字）" : "也可以自己写（留空就用上面的选项）");
            const modeHint = question.multi
              ? "可多选" + (question.maxSelect && question.maxSelect > 0 ? "，最多 " + question.maxSelect + " 项" : "")
              : "单选";
            return (
              <section
                key={question.id}
                id={"pq-q-" + question.id}
                className={"pq-question" + (answered ? " answered" : "") + (missingNow ? " missing" : "")}
                aria-labelledby={"pq-t-" + question.id}
              >
                <div className="pq-q-head">
                  <span className={"pq-q-index" + (answered ? " done" : "")} aria-hidden="true">
                    {answered ? <CheckIcon size={12} /> : index + 1}
                  </span>
                  <div className="pq-q-title-wrap">
                    <div className="pq-q-title" id={"pq-t-" + question.id}>
                      <span>{question.title}</span>
                      {isRel ? <span className="pq-rel-mark">对话关系</span> : null}
                    </div>
                    <div className="pq-q-hint">
                      {question.hint ? question.hint + " · " : ""}
                      {modeHint}
                      {question.allowCustom ? " · 可自定义" : ""}
                    </div>
                  </div>
                </div>

                <div
                  className="pq-options"
                  role={question.multi ? "group" : "radiogroup"}
                  aria-labelledby={"pq-t-" + question.id}
                >
                  {question.options.map((option) => {
                    const on = draft.selected.includes(option.id);
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role={question.multi ? "checkbox" : "radio"}
                        aria-checked={on}
                        className={"pq-option" + (on ? " on" : "")}
                        onClick={() => toggleOption(question, option.id)}
                      >
                        <span className="pq-option-label">{option.label}</span>
                        <span className="pq-option-mark" aria-hidden="true">
                          {on ? <CheckIcon size={11} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {question.allowCustom ? (
                  <div className="pq-custom">
                    <input
                      value={draft.custom}
                      maxLength={maxCustom}
                      placeholder={customPlaceholder}
                      aria-label={question.title + "：自定义"}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => changeCustom(question, event.target.value)}
                    />
                    {draft.custom.length > 0 || isRel ? (
                      <span className={"pq-custom-count" + (draft.custom.length >= maxCustom ? " full" : "")}>
                        {draft.custom.length}/{maxCustom}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {missingNow ? (
                  <div className="pq-q-missing" role="alert">
                    这题还没选：点一个选项{question.allowCustom ? "，或在上面自己写" : ""}
                  </div>
                ) : null}
                {limitNotice?.id === question.id ? (
                  <div className="pq-q-missing pq-q-limit" role="status">
                    {limitNotice.text}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      </div>
    );
  })();

  return createPortal(
    <div className="backdrop pq-backdrop" onClick={onBackdrop}>
      <div
        className="dialog pq-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pq-title"
        data-step={step}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head pq-head">
          <div className="pq-head-icon" aria-hidden="true">
            <SparkIcon size={18} />
          </div>
          <div className="pq-head-main">
            <div className="dialog-title" id="pq-title">
              {titleText}
            </div>
            <div className="pq-head-note">
              {step === "intro"
                ? "选一选，生成一张可以直接用的人格卡"
                : (currentMode.label + "版 · 共 " + visibleQuestions.length + " 题 · 生成后仍可继续编辑")}
            </div>
          </div>
          <button type="button" className="icon-btn pq-close" onClick={requestClose} disabled={busy} aria-label="关闭">
            <CloseIcon size={16} />
          </button>
        </div>

        {body}

        <div className="dialog-foot pq-foot">
          {step === "quiz" ? (
            <button type="button" className="btn pq-back" disabled={busy} onClick={() => setStep("intro")}>
              上一步
            </button>
          ) : null}
          <button type="button" className="btn" onClick={requestClose} disabled={busy}>
            取消
          </button>
          {step === "intro" ? (
            <button type="button" className="btn primary" disabled={!meta || loading || busy} onClick={goQuiz}>
              下一步：开始答题
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy || !meta} onClick={() => void submit()}>
              {busy ? "正在生成…" : "生成人格卡"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}