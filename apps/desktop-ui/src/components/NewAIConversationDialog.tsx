import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { api, mediaUrl } from "../api";
import {
  CONVERSATION_LANGUAGES,
  PERSONA_MAX,
  RELATIONSHIP_MAX,
  RELATIONSHIP_PRESETS,
  conversationLanguage,
  languageName,
} from "../conversation-options";
import { cropSquareJpeg } from "../deco/avatar";
import { CameraIcon, CloseIcon, WhaleLogo } from "../Icons";
import type { ConversationInfo } from "../types";
import PersonaEditor from "./PersonaEditor";
import "../styles/persona-v14.css";

export interface NewAIConversationDialogProps {
  onClose: () => void;
  /** 创建成功：主机已落库，由父组件关闭弹窗并切到新会话 */
  onCreated: (conversation: ConversationInfo) => void | Promise<void>;
  onToast: (text: string) => void;
}

// ---------- 下面几个小组件也供 ConversationDialog（本对话设置）复用，保证两处字段体验一致 ----------

function P14Avatar({
  mediaId,
  globalMediaId,
  size = 56,
}: {
  mediaId?: string;
  globalMediaId?: string;
  size?: number;
}) {
  const effective = (mediaId ?? "").trim() || (globalMediaId ?? "").trim();
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [effective]);
  return (
    <div className="p14-avatar" style={{ width: size, height: size }}>
      {effective && !broken ? (
        <img src={mediaUrl(effective)} alt="" draggable={false} onError={() => setBroken(true)} />
      ) : (
        <WhaleLogo size={Math.round(size * 0.46)} />
      )}
    </div>
  );
}

/** 关系标签：预设快捷 + 自定义输入，留空 = 不显示。 */
export function RelationshipInput({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  const inputId = useId();
  const current = value.trim();
  const over = current.length > RELATIONSHIP_MAX;
  return (
    <div className="field p14-rel-field">
      <label htmlFor={inputId}>关系</label>
      <div className="p14-chip-row" role="group" aria-label="关系预设">
        {RELATIONSHIP_PRESETS.map((preset) => {
          const on = current === preset;
          return (
            <button
              key={preset}
              type="button"
              className={"p14-chip" + (on ? " on" : "")}
              aria-pressed={on}
              onClick={() => onChange(on ? "" : preset)}
            >
              {preset}
            </button>
          );
        })}
      </div>
      <div className="p14-rel-input-row">
        <input
          id={inputId}
          value={value}
          maxLength={RELATIONSHIP_MAX}
          placeholder="也可以自己写（≤12 字），留空不显示"
          onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}
        />
        {value ? (
          <button type="button" className="p14-clear-btn" onClick={() => onChange("")}>
            清空
          </button>
        ) : null}
      </div>
      <div className="p14-field-foot">
        <span className="p14-field-hint">
          {hint ?? "显示在名字右侧的蓝色小牌，排在 AI 蓝牌左边；选预设或自定义，留空不显示。"}
        </span>
        <span className={"p14-counter" + (over ? " over" : "")}>
          {current.length}/{RELATIONSHIP_MAX}
        </span>
      </div>
    </div>
  );
}

/** 对方头像：上传裁方图 → /upload → 保存 mediaId；留空沿用全局头像。 */
export function AvatarInput({
  value,
  onChange,
  onToast,
  globalMediaId,
  onUploadingChange,
  successToast = "头像已上传，保存后只对这个对话生效",
}: {
  value: string;
  onChange: (mediaId: string) => void;
  onToast: (text: string) => void;
  /** 全局「大肥鱼」头像 mediaId，仅用于未设置时的预览 */
  globalMediaId?: string;
  onUploadingChange?: (uploading: boolean) => void;
  /** 上传成功后的提示；新建对话传「创建后…」 */
  successToast?: string;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const looksImage = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name);
    if (!looksImage) {
      onToast("请选择图片文件（jpg / png / webp）");
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      onToast("图片太大了（超过 20MB），换一张小一点的");
      return;
    }
    setUploading(true);
    onUploadingChange?.(true);
    try {
      const raw = new Uint8Array(await file.arrayBuffer());
      const cropped = await cropSquareJpeg(raw, 256);
      const uploaded = await api.upload(cropped, "avatar.jpg", "image/jpeg");
      if (!uploaded?.id) throw new Error("主机没有返回 mediaId");
      onChange(uploaded.id);
      onToast(successToast);
    } catch (error) {
      onToast("头像上传失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  };

  return (
    <div className="field p14-avatar-field">
      <label>对方头像</label>
      <div className="p14-avatar-row">
        <P14Avatar mediaId={value} globalMediaId={globalMediaId} size={56} />
        <div className="p14-avatar-side">
          <div className="p14-avatar-btns">
            <button
              type="button"
              className="btn p14-mini-btn"
              disabled={uploading}
              onClick={() => {
                const input = fileRef.current;
                if (!input) return;
                input.value = "";
                input.click();
              }}
            >
              <CameraIcon size={13} />
              <span>{uploading ? "上传中…" : value ? "更换头像" : "上传头像"}</span>
            </button>
            {value ? (
              <button
                type="button"
                className="btn p14-mini-btn"
                disabled={uploading}
                onClick={() => {
                  onChange("");
                  onToast("已恢复默认头像");
                }}
              >
                恢复默认
              </button>
            ) : null}
          </div>
          <div className="p14-field-hint">
            {value ? "只影响这个对话的对方头像；会话列表、聊天顶部和 AI 消息都会用它。" : "未设置：沿用全局「大肥鱼」头像。"}
          </div>
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
        hidden
        disabled={uploading}
        onChange={(event) => void onFile(event)}
      />
    </div>
  );
}

/** 对方使用语言 + 自动翻译开关（中文时禁用翻译开关）。 */
export function ConversationLanguageFields({
  language,
  onLanguage,
  autoTranslate,
  onAutoTranslate,
}: {
  language: string;
  onLanguage: (code: string) => void;
  autoTranslate: boolean;
  onAutoTranslate: (on: boolean) => void;
}) {
  const langId = useId();
  const code = conversationLanguage({ language });
  const translatable = code !== "zh";
  const on = translatable && autoTranslate;
  return (
    <div className="p14-grid-2">
      <div className="field">
        <label htmlFor={langId}>对方使用语言</label>
        <select id={langId} value={code} onChange={(event) => onLanguage(event.target.value)}>
          {CONVERSATION_LANGUAGES.map((item) => (
            <option key={item.code} value={item.code}>
              {item.label}
            </option>
          ))}
        </select>
        <div className="p14-field-hint">AI 用这种语言回复你，也决定翻译的目标语言；旧会话默认中文。</div>
      </div>
      <div className={"p14-toggle-field" + (translatable ? "" : " disabled")}>
        <div className="p14-toggle-main">
          <div className="p14-toggle-label">
            <span>自动翻译</span>
            <span className={"p14-badge " + (translatable ? (autoTranslate ? "on" : "off") : "muted")}>
              {translatable ? (autoTranslate ? "已开启" : "已关闭") : "中文无需翻译"}
            </span>
          </div>
          <div className="p14-field-hint">
            {translatable
              ? "新消息自动翻译：对方的话给你看中文，你的话翻成" +
                languageName(code) +
                "（仅你可见）；关掉后仍可在消息右键手动翻译。"
              : "当前是中文，不触发翻译；切换成其他语言后才会生效。"}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="自动翻译"
          className={"switch" + (on ? " on" : "")}
          disabled={!translatable}
          onClick={() => onAutoTranslate(!autoTranslate)}
        />
      </div>
    </div>
  );
}

/** 会话外观预览：头像 + 名字 + 关系蓝牌 + AI 蓝牌 + 语言/翻译状态。 */
export function ConversationIdentityPreview({
  title,
  relationship,
  avatarMediaId,
  globalAvatarMediaId,
  language,
  autoTranslate,
}: {
  title: string;
  relationship: string;
  avatarMediaId?: string;
  globalAvatarMediaId?: string;
  language: string;
  autoTranslate: boolean;
}) {
  const cleanTitle = title.trim();
  const rel = relationship.trim();
  const code = conversationLanguage({ language });
  return (
    <div className="p14-preview" role="group" aria-label="会话外观预览">
      <P14Avatar mediaId={avatarMediaId} globalMediaId={globalAvatarMediaId} size={52} />
      <div className="p14-preview-main">
        <div className="p14-preview-name">
          <span className={"p14-preview-title" + (cleanTitle ? "" : " placeholder")}>{cleanTitle || "未命名 AI 伙伴"}</span>
          {rel ? <span className="rel-tag">{rel}</span> : <span className="p14-rel-placeholder">关系</span>}
          <span className="conv-tag">AI</span>
        </div>
        <div className="p14-preview-meta">
          <span>对方语言：{languageName(code)}</span>
          <span className="p14-dot" aria-hidden="true">
            ·
          </span>
          <span>{code === "zh" ? "中文对话无需翻译" : autoTranslate ? "自动翻译：开" : "自动翻译：关"}</span>
        </div>
      </div>
      <span className="p14-preview-tag">预览</span>
    </div>
  );
}

/**
 * 新建 AI 对话：名字、关系、对方语言、自动翻译、头像、人格卡（导入/参考/选择题/原始 Markdown）。
 * 自己调 api.createConversation，成功后把会话交给 onCreated（App 负责关弹窗 + 切会话）。
 */
export default function NewAIConversationDialog({ onClose, onCreated, onToast }: NewAIConversationDialogProps) {
  const titleId = useId();
  const [title, setTitle] = useState("");
  const [relationship, setRelationship] = useState("");
  const [language, setLanguage] = useState("zh");
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [avatarMediaId, setAvatarMediaId] = useState("");
  const [persona, setPersona] = useState("");
  const [globalAvatarId, setGlobalAvatarId] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .deco()
      .then((data) => {
        if (!cancelled) setGlobalAvatarId(data.avatars?.dsh ?? "");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const requestClose = () => {
    if (busy) return;
    onClose();
  };

  const create = async () => {
    if (busy || avatarBusy) return;
    if (persona.length > PERSONA_MAX) {
      onToast("人格卡最多 " + PERSONA_MAX + " 字，请先删减（当前 " + persona.length + " 字）");
      return;
    }
    const cleanTitle = title.trim() || "AI 会话";
    const cleanRel = relationship.trim().slice(0, RELATIONSHIP_MAX);
    const cleanLang = conversationLanguage({ language });
    setBusy(true);
    try {
      const result = await api.createConversation({
        title: cleanTitle,
        language: cleanLang,
        relationship: cleanRel,
        persona: persona.trim() ? persona : "",
        autoTranslate,
        avatarMediaId: avatarMediaId.trim(),
      });
      if (!result?.conversation?.id) throw new Error("主机没有返回新会话");
      await onCreated(result.conversation);
    } catch (error) {
      onToast(error instanceof Error ? error.message : "创建失败，请稍后再试");
    } finally {
      setBusy(false);
    }
  };

  const closeDisabled = busy;

  return (
    <div className="backdrop p14-backdrop" onClick={requestClose}>
      <div
        className="dialog p14-dialog p14-new-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="p14-new-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head p14-head">
          <div className="p14-head-main">
            <div className="dialog-title" id="p14-new-title">
              新建 AI 对话
            </div>
            <div className="p14-subtitle">挑一个名字、关系和说话语言；人格卡留空就跟随全局</div>
          </div>
          <button
            type="button"
            className="icon-btn p14-close"
            onClick={requestClose}
            disabled={closeDisabled}
            aria-label="关闭"
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="dialog-body p14-body">
          <ConversationIdentityPreview
            title={title}
            relationship={relationship}
            avatarMediaId={avatarMediaId}
            globalAvatarMediaId={globalAvatarId}
            language={language}
            autoTranslate={autoTranslate}
          />

          <div className="field">
            <label htmlFor={titleId}>名字</label>
            <input
              id={titleId}
              value={title}
              autoFocus
              placeholder="比如：小满、阿澈"
              onChange={(event: ChangeEvent<HTMLInputElement>) => setTitle(event.target.value)}
            />
            <div className="p14-field-hint">显示在会话列表和聊天顶部；留空就叫「AI 会话」。</div>
          </div>

          <RelationshipInput value={relationship} onChange={setRelationship} />

          <ConversationLanguageFields
            language={language}
            onLanguage={setLanguage}
            autoTranslate={autoTranslate}
            onAutoTranslate={setAutoTranslate}
          />

          <AvatarInput
            value={avatarMediaId}
            onChange={setAvatarMediaId}
            onToast={onToast}
            globalMediaId={globalAvatarId}
            onUploadingChange={setAvatarBusy}
            successToast="头像已上传，创建后只对这个对话生效"
          />

          <div className="p14-section">
            <PersonaEditor
              compact
              value={persona}
              onChange={setPersona}
              onToast={onToast}
              title="人格卡（可选）"
              hint="留空 = 跟随全局人格；写一份完整人格卡，也可以上传 .md、下载参考模板或用「人格选择题」生成。生成后名字和关系会同步回这里。"
              name={title}
              relationship={relationship}
              onQuizResult={(result) => {
                if (result.name) setTitle(result.name);
                if (result.relationship) setRelationship(result.relationship.slice(0, RELATIONSHIP_MAX));
              }}
            />
          </div>

          <div className="p14-note">
            <span>
              旧的短人设已移到「本对话设置」里保留兼容；新对话建议直接用完整人格卡。创建后还能在「本对话设置」里继续改。
            </span>
          </div>
        </div>

        <div className="dialog-foot p14-foot">
          <span className="p14-foot-note">创建后可在右上角齿轮里继续调整</span>
          <button type="button" className="btn" onClick={requestClose} disabled={closeDisabled}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={busy || avatarBusy} onClick={() => void create()}>
            {busy ? "创建中…" : avatarBusy ? "头像上传中…" : "创建对话"}
          </button>
        </div>
      </div>
    </div>
  );
}