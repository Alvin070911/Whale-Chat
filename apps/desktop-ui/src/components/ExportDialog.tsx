import { useState } from "react";
import type { ExportFormat } from "../export";
import type { ConversationInfo } from "../types";
import { CheckIcon, DownloadIcon } from "../Icons";
import "../styles/export.css";

interface FormatOption {
  id: ExportFormat;
  label: string;
  badge?: string;
  description: string;
}

const OPTIONS: FormatOption[] = [
  {
    id: "zip",
    label: "完整 ZIP 包",
    badge: "推荐",
    description: "包含 聊天记录.md、聊天记录长图.png 和 assets/（聊天图片、表情包与链接卡片缩略图）。",
  },
  {
    id: "markdown",
    label: "Markdown 文件",
    description: "文字、时间、发送方、图片和链接卡片；图片内嵌在文件里，单独打开也能直接查看。",
  },
  {
    id: "image",
    label: "长图（PNG）",
    description: "单张长图，含聊天图片、表情包与链接卡片，沿用现有深色导出样式。",
  },
];

export interface ExportDialogProps {
  conversation: ConversationInfo | null;
  loadedCount: number;
  busy: boolean;
  progress: string;
  error: string | null;
  warning: string | null;
  onClose: () => void;
  onExport: (formats: ExportFormat[]) => void;
}

/** 导出聊天记录：多选 ZIP / Markdown / 长图，任意组合；默认勾选完整 ZIP。 */
export default function ExportDialog({ conversation, loadedCount, busy, progress, error, warning, onClose, onExport }: ExportDialogProps) {
  const [selected, setSelected] = useState<Record<ExportFormat, boolean>>({ zip: true, markdown: false, image: false });
  const formats: ExportFormat[] = OPTIONS.filter((option) => selected[option.id]).map((option) => option.id);
  const toggle = (id: ExportFormat) => {
    if (busy) return;
    setSelected((current) => ({ ...current, [id]: !current[id] }));
  };

  return (
    <div
      className="backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="dialog export-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="导出聊天记录"
        aria-busy={busy}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head">
          <div className="dialog-title">导出聊天记录</div>
        </div>
        <div className="dialog-body">
          <div className="export-summary">
            「<strong>{conversation?.title ?? "聊天"}</strong>」当前已加载 {loadedCount} 条；导出时会从主机读取完整聊天记录（含更早的消息），导出后自己选存哪儿。
          </div>
          <div className="export-formats" role="group" aria-label="导出格式（可多选）">
            {OPTIONS.map((option) => {
              const on = selected[option.id];
              return (
                <button
                  key={option.id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={busy}
                  className={"export-format" + (on ? " on" : "")}
                  onClick={() => toggle(option.id)}
                >
                  <span className="export-format-mark" aria-hidden="true">
                    {on ? <CheckIcon size={12} /> : null}
                  </span>
                  <span className="export-format-text">
                    <span className="export-format-head">
                      <span className="export-format-label">{option.label}</span>
                      {option.badge ? <span className="export-format-badge">{option.badge}</span> : null}
                    </span>
                    <span className="export-format-desc">{option.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="export-note">
            可任意组合；同时选择多项时会依次弹出对应文件的保存位置。单独 Markdown 会内嵌图片；ZIP 内使用 assets/ 相对路径，解压后请保持目录结构。
          </div>
          {busy ? (
            <div className="export-progress" role="status" aria-live="polite">
              {progress || "正在准备导出…"}
            </div>
          ) : null}
          {error ? (
            <div className="export-error" role="alert">
              {error}
            </div>
          ) : null}
          {warning ? (
            <div className="export-warning" role="status">
              {warning}
            </div>
          ) : null}
        </div>
        <div className="dialog-foot">
          <button className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={busy || formats.length === 0}
            title={formats.length === 0 ? "至少选择一种导出格式" : "导出所选格式"}
            onClick={() => {
              if (busy || formats.length === 0) return;
              onExport(formats);
            }}
          >
            <DownloadIcon size={14} />
            {busy ? "正在导出…" : formats.length === 0 ? "请选择格式" : "导出"}
          </button>
        </div>
      </div>
    </div>
  );
}
