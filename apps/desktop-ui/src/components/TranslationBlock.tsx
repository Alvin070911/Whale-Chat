import type { TranslationState, WhaleMessage } from "../types";
import { translationLabel } from "../conversation-options";
import "../styles/chat-v14.css";

/**
 * 气泡下方的译文块（v1.4 #5）：原文永远保留，译文只显示给本机。
 * - 等待：译文 · 中文 / 译文 · 日语（仅你可见） + 「翻译中…」
 * - 完成：标题 + 译文正文
 * - 失败：标题 + 「翻译失败」+ 重试；若之前有旧译文则保留旧译文
 * 不改变气泡/链接卡片/多气泡布局：它只是 .msg-col 里气泡下面的一个独立块。
 */
export default function TranslationBlock({
  message,
  state,
  conversationLanguage,
  onRetry,
}: {
  message: WhaleMessage;
  state: TranslationState;
  /** 当前会话的对方语言代码（zh/ja/...），用于「我的消息」默认目标语言标签 */
  conversationLanguage: string;
  /** 失败时的手动重试（强制重新翻译） */
  onRetry?: () => void;
}) {
  const label = translationLabel(message, { language: conversationLanguage }, state.lang);
  const fromAI = message.sender === "dsh";
  return (
    <div
      className={"translation-block " + state.status + (fromAI ? " from-ai" : " from-mine")}
      data-translation-for={message.id}
      title={state.status === "error" ? (state.error || "翻译失败") : undefined}
    >
      <div className="translation-head">
        <span className="translation-label">{label}</span>
        {state.status === "pending" ? <span className="translation-status pending">翻译中…</span> : null}
        {state.status === "error" ? (
          <span className="translation-status error">
            翻译失败
            {onRetry ? (
              <button
                type="button"
                className="translation-retry"
                onClick={(event) => {
                  event.stopPropagation();
                  onRetry();
                }}
              >
                重试
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {state.text ? <div className="translation-text">{state.text}</div> : null}
    </div>
  );
}
