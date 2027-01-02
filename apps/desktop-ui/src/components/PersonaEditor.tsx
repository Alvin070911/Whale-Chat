import { useEffect, useId, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { getApiBase } from "../api";
import { PERSONA_MAX } from "../conversation-options";
import { DownloadIcon, EyeIcon, FileIcon, SparkIcon } from "../Icons";
import type { PersonaQuizResult } from "../types";
import PersonaQuizDialog from "./PersonaQuizDialog";
import "../styles/persona-v14.css";

export interface PersonaEditorProps {
  /** 人格卡 Markdown 原文 */
  value: string;
  onChange: (value: string) => void;
  onToast: (text: string) => void;
  /** 人格选择题的名字初值（通常是对话名 / 角色名） */
  name?: string;
  /** 人格选择题的关系初值（通常是对话关系） */
  relationship?: string;
  /** 选择题生成后回调：父组件可据此同步名字 / 关系 */
  onQuizResult?: (result: PersonaQuizResult) => void;
  /** 允许的最大字数；默认与主机一致 20000 */
  maxLength?: number;
  /** 编辑区最少行数；默认 12（紧凑模式 6） */
  minRows?: number;
  title?: ReactNode;
  hint?: ReactNode;
  placeholder?: string;
  /** 工具栏最右侧的额外内容（例如全局编辑器的「清空」） */
  extraActions?: ReactNode;
  compact?: boolean;
  className?: string;
}

const DEFAULT_PLACEHOLDER = [
  "在这里直接写人格卡 Markdown；留空就跟随全局人格。",
  "",
  "不知道怎么写？点上面的「下载参考模板」看示例，或者用「人格选择题」30 秒生成一张，再接着改。",
  "",
  "比如：",
  "你叫「小满」，是住在鲸聊里的 AI 伙伴。和你说话的是这台电脑的主人，是熟人，不是客户、不是用户。",
  "【硬格式】",
  "- 日常闲聊不用 Markdown、不写动作描写；步骤/对比/数据/代码可用 Markdown；一条一行，一轮 1~2 条，单条不超过 30 字。",
  "【说话方式】",
  "- 口语、短句，先接话再展开；不说「作为 AI」「有什么可以帮你」。",
].join("\n");

const REFERENCE_URL = () => getApiBase() + "/persona/template";

/**
 * 人格卡编辑器：原始 Markdown 编辑 + 导入 .md + 下载参考 + 人格选择题 + 预览。
 * 新建对话、本对话设置、全局人格编辑共用同一套；不解析旧的七/九段格式。
 */
export default function PersonaEditor({
  value,
  onChange,
  onToast,
  name,
  relationship,
  onQuizResult,
  maxLength = PERSONA_MAX,
  minRows,
  title,
  hint,
  placeholder = DEFAULT_PLACEHOLDER,
  extraActions,
  compact = false,
  className,
}: PersonaEditorProps) {
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [preview, setPreview] = useState(false);
  const [quizOpen, setQuizOpen] = useState(false);
  /** 选择题初值：跟随外部名字/关系；外部没回写时保留上次生成结果，方便再次打开 */
  const [seed, setSeed] = useState({ name: (name ?? "").trim(), relationship: (relationship ?? "").trim() });

  useEffect(() => {
    setSeed({ name: (name ?? "").trim(), relationship: (relationship ?? "").trim() });
  }, [name, relationship]);

  const over = value.length > maxLength;
  const rows = minRows ?? (compact ? 6 : 12);

  const pickFile = () => {
    const input = fileRef.current;
    if (!input) return;
    input.value = "";
    input.click();
  };

  const onFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) {
        onToast("文件太大了（超过 2MB）；人格卡一般只有几千字");
        return;
      }
      const raw = await file.text();
      const text = raw.replace(/\r\n?/g, "\n");
      if (!text.trim()) {
        onToast("这个文件是空的，没有可导入的内容");
        return;
      }
      if (text.length > maxLength) {
        onChange(text.slice(0, maxLength));
        onToast("文件超过 " + maxLength + " 字，已截取前 " + maxLength + " 字，检查一下再保存");
      } else {
        onChange(text);
        onToast("已导入 " + file.name + "，检查一下再保存");
      }
      setPreview(false);
    } catch (error) {
      onToast("导入失败：" + (error instanceof Error ? error.message : String(error)));
    }
  };

  const onQuizDone = (result: PersonaQuizResult) => {
    onChange(result.markdown);
    const nextName = (result.name || seed.name || "").trim();
    const nextRel = (result.relationship ?? seed.relationship ?? "").trim();
    setSeed({ name: nextName, relationship: nextRel });
    setPreview(false);
    onQuizResult?.(result);
    setQuizOpen(false);
  };

  return (
    <div className={"pe-root" + (compact ? " compact" : "") + (className ? " " + className : "")}>
      {title || hint ? (
        <div className="pe-head">
          {title ? (
            <label className="pe-title" htmlFor={inputId}>
              {title}
            </label>
          ) : null}
          {hint ? <div className="pe-hint">{hint}</div> : null}
        </div>
      ) : null}

      <div className="pe-toolbar" role="toolbar" aria-label="人格卡工具">
        <button type="button" className="pe-tool" onClick={pickFile}>
          <FileIcon size={13} />
          <span>导入 .md</span>
        </button>
        <a
          className="pe-tool"
          href={REFERENCE_URL()}
          download="whalechat-persona-reference.md"
          title="下载新手参考模板（whalechat-persona-reference.md）"
        >
          <DownloadIcon size={13} />
          <span>下载参考模板</span>
        </a>
        <button type="button" className="pe-tool pe-tool-accent" onClick={() => setQuizOpen(true)}>
          <SparkIcon size={13} />
          <span>人格选择题</span>
        </button>
        <button
          type="button"
          className={"pe-tool" + (preview ? " on" : "")}
          aria-pressed={preview}
          onClick={() => setPreview((current) => !current)}
        >
          <EyeIcon size={13} />
          <span>{preview ? "回到编辑" : "预览"}</span>
        </button>
        {extraActions}
        <span className={"pe-count" + (over ? " over" : "")} aria-live="polite">
          {value.length} / {maxLength} 字
        </span>
      </div>

      {over ? (
        <div className="pe-over" role="alert">
          超出 {value.length - maxLength} 字：请删减到 {maxLength} 字以内再保存。
        </div>
      ) : null}

      {preview ? (
        <div className="pe-preview" aria-label="人格卡预览" role="region">
          {value.trim() ? value : "（还没有内容）"}
        </div>
      ) : (
        <textarea
          id={inputId}
          className="pe-textarea"
          value={value}
          rows={rows}
          maxLength={maxLength}
          spellCheck={false}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )}

      <input
        ref={fileRef}
        className="pe-file-input"
        type="file"
        accept=".md,.markdown,.txt,text/markdown,text/plain"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => void onFilePicked(event)}
      />

      {quizOpen ? (
        <PersonaQuizDialog
          name={seed.name}
          relationship={seed.relationship}
          onClose={() => setQuizOpen(false)}
          onToast={onToast}
          onDone={onQuizDone}
        />
      ) : null}
    </div>
  );
}
