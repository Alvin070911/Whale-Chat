import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWithToken, getApiBase } from "../api";
import { PERSONA_MAX } from "../conversation-options";
import { CloseIcon } from "../Icons";
import PersonaEditor from "./PersonaEditor";
import "../styles/persona-v14.css";

/**
 * 全局人格编辑：原始 Markdown 编辑器（不再拆七/九段），支持导入 .md、下载新参考模板、
 * 人格选择题、预览与保存。保存写入 GET/POST /persona。
 */
export function PersonaDialog({ onClose, onToast }: { onClose: () => void; onToast: (text: string) => void }) {
  const [markdown, setMarkdown] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  /** 清空需要点两次确认（不用全局确认框，避免被本弹窗更高的层级盖住） */
  const [confirmClear, setConfirmClear] = useState(false);
  const confirmTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    setLoadError("");
    try {
      const response = await fetchWithToken(getApiBase() + "/persona");
      if (!response.ok) throw new Error("读取失败（" + response.status + "）");
      const data = (await response.json()) as { markdown?: string };
      setMarkdown(typeof data.markdown === "string" ? data.markdown : "");
      setStatus("ready");
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "读取全局人格失败");
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => () => {
      if (confirmTimer.current) window.clearTimeout(confirmTimer.current);
    },
    [],
  );

  const over = markdown.length > PERSONA_MAX;

  const requestClose = () => {
    if (busy) return;
    onClose();
  };

  const save = async () => {
    if (busy || status !== "ready") return;
    if (over) {
      onToast("人格卡最多 " + PERSONA_MAX + " 字，请先删减（当前 " + markdown.length + " 字）");
      return;
    }
    setBusy(true);
    try {
      const response = await fetchWithToken(getApiBase() + "/persona", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ markdown }),
      });
      if (!response.ok) {
        let detail = "";
        try {
          detail = ((await response.json()) as { error?: string }).error ?? "";
        } catch {
          detail = "";
        }
        throw new Error(detail || "保存失败（" + response.status + "）");
      }
      try {
        window.dispatchEvent(new CustomEvent("whale:persona-saved", { detail: { markdown } }));
      } catch {
        // 广播失败不影响保存结果
      }
      onToast("全局人格已保存，新会话和跟随全局的对话下一条消息生效");
      onClose();
    } catch (error) {
      onToast("保存失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const clearAll = () => {
    if (busy || !markdown) return;
    if (!confirmClear) {
      setConfirmClear(true);
      onToast("再点一次「确认清空」清空内容（需点保存才生效）");
      if (confirmTimer.current) window.clearTimeout(confirmTimer.current);
      confirmTimer.current = window.setTimeout(() => setConfirmClear(false), 3200);
      return;
    }
    if (confirmTimer.current) window.clearTimeout(confirmTimer.current);
    confirmTimer.current = null;
    setConfirmClear(false);
    setMarkdown("");
    onToast("已清空内容，点「保存」后才生效");
  };

  return (
    <div className="backdrop p14-backdrop p14-backdrop-top" onClick={requestClose}>
      <div
        className="dialog p14-dialog p14-persona-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="p14-persona-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head p14-head">
          <div className="p14-head-main">
            <div className="dialog-title" id="p14-persona-title">
              编辑全局人格
            </div>
            <div className="p14-subtitle">写给 AI 看的，不是写给产品经理看的；保存后新会话和跟随全局的对话下一条消息生效</div>
          </div>
          <button type="button" className="icon-btn p14-close" onClick={requestClose} disabled={busy} aria-label="关闭">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="dialog-body p14-body">
          {status === "loading" ? (
            <div className="p14-state">
              <div className="spinner p14-spinner" aria-hidden="true" />
              <div>正在读取全局人格…</div>
            </div>
          ) : status === "error" ? (
            <div className="p14-state">
              <div className="p14-state-title">全局人格暂时读不到</div>
              <div className="p14-state-msg">
                {loadError}。为了不覆盖已有设置，读取成功后才能保存；也可以重试。
              </div>
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
            </div>
          ) : (
            <>
              <div className="p14-note">
                <span>
                  这里改的是全局人格：所有没单独设置人格卡的 AI 对话都跟随它。想给某个对话单独换人格，去那个对话右上角的「本对话设置」。
                </span>
              </div>
              <PersonaEditor
                value={markdown}
                onChange={setMarkdown}
                onToast={onToast}
                title="人格卡 Markdown"
                hint="直接写完整人格卡（参考模板已是新格式）；也可以导入自己的 .md，或用「人格选择题」先生成一张再改。"
                minRows={16}
                extraActions={
                  <button
                    type="button"
                    className={"pe-tool" + (confirmClear ? " pe-tool-danger" : "")}
                    disabled={busy || !markdown}
                    onClick={clearAll}
                  >
                    {confirmClear ? "确认清空" : "清空"}
                  </button>
                }
              />
            </>
          )}
        </div>

        <div className="dialog-foot p14-foot">
          <span className="p14-foot-note">保存后新会话立刻按新人格开始</span>
          <button type="button" className="btn" onClick={requestClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || status !== "ready" || over}
            onClick={() => void save()}
            title={status !== "ready" ? "读取成功后才能保存" : over ? "超出 " + PERSONA_MAX + " 字上限" : undefined}
          >
            {busy ? "保存中…" : over ? "超出字数" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default PersonaDialog;