import { useEffect, useId, useRef, useState } from "react";
import { api, getApiBase, fetchWithToken } from "../api";
import {
  PERSONA_MAX,
  RELATIONSHIP_MAX,
  autoTranslateOn,
  conversationLanguage,
} from "../conversation-options";
import { CloseIcon } from "../Icons";
import type { ConversationInfo } from "../types";
import PersonaEditor from "./PersonaEditor";
import {
  AvatarInput,
  ConversationIdentityPreview,
  ConversationLanguageFields,
  RelationshipInput,
} from "./NewAIConversationDialog";
import "../styles/persona-v14.css";

/** 本对话可以单独覆盖的拟人旋钮（没覆盖的跟随全局设置）。 */
const BEHAVIOR_FIELDS: {
  key: string;
  label: string;
  unit: string;
  scale: number;
  min: number;
  max: number;
  step: number;
  fallback: number;
}[] = [
  { key: "ignoreRate", label: "走神不回", unit: "%", scale: 100, min: 0, max: 0.2, step: 0.01, fallback: 0.05 },
  { key: "observeMinMs", label: "观望最短", unit: "秒", scale: 1 / 1000, min: 0, max: 40, step: 0.5, fallback: 8000 },
  { key: "observeMaxMs", label: "观望最长", unit: "秒", scale: 1 / 1000, min: 0, max: 60, step: 0.5, fallback: 25000 },
  { key: "typoRate", label: "手滑打错", unit: "%", scale: 100, min: 0, max: 0.1, step: 0.01, fallback: 0.03 },
  { key: "recallRate", label: "发完撤回", unit: "%", scale: 100, min: 0, max: 0.1, step: 0.01, fallback: 0.02 },
  { key: "maxChars", label: "单条最多", unit: "字", scale: 1, min: 8, max: 120, step: 1, fallback: 30 },
  { key: "maxBubbles", label: "一轮最多", unit: "条", scale: 1, min: 1, max: 6, step: 1, fallback: 3 },
];

const round2 = (value: number) => Math.round(value * 100) / 100;

type VoiceItem = { id: string; engine: "rvc" | "gpt"; name: string; available: boolean };

/**
 * 编辑某个 AI 会话自己的设置：
 * 名字、关系、对方语言、自动翻译、头像、人格卡（完整 Markdown）、旧短人设（兼容保留），
 * 以及拟人 / 音色的单独覆盖。保存调用 api.updateConversation，成功后 onSaved(更新后的会话)。
 */
export default function ConversationDialog({
  conversation,
  onClose,
  onSaved,
  onToast,
  onEditGlobal,
}: {
  conversation: ConversationInfo;
  onClose: () => void;
  onSaved: (next: ConversationInfo) => void;
  onToast: (text: string) => void;
  onEditGlobal?: () => void;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const roleId = useId();
  const [title, setTitle] = useState(conversation.title);
  const [relationship, setRelationship] = useState(conversation.relationship ?? "");
  const [language, setLanguage] = useState(conversationLanguage(conversation));
  const [autoTranslate, setAutoTranslate] = useState(autoTranslateOn(conversation));
  const [avatarMediaId, setAvatarMediaId] = useState(conversation.avatarMediaId ?? "");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [persona, setPersona] = useState(conversation.persona ?? "");
  const [role, setRole] = useState(conversation.role ?? "");
  const [behavior, setBehavior] = useState<Record<string, number>>(conversation.behavior ?? {});
  const [voice, setVoice] = useState<{ mode?: "rvc" | "gpt"; id?: string; coverId?: string }>(
    conversation.voice ?? {},
  );
  const [globalBehavior, setGlobalBehavior] = useState<Record<string, number>>({});
  const [globalPersona, setGlobalPersona] = useState("");
  const [globalPersonaLoaded, setGlobalPersonaLoaded] = useState(false);
  const [globalAvatarId, setGlobalAvatarId] = useState("");
  const [busy, setBusy] = useState(false);
  /** 本机声音插件里实际有的音色；null = 还在读，[] = 没检测到 */
  const [voiceItems, setVoiceItems] = useState<VoiceItem[] | null>(null);
  const [voicePluginOnline, setVoicePluginOnline] = useState<boolean | null>(null);

  useEffect(() => {
    // 打开时回到顶部：内容比手机屏幕长，别一进来就停在中间
    bodyRef.current?.scrollTo({ top: 0 });
    let cancelled = false;
    // 从本弹窗里打开全局人格编辑并保存后，把全局人格提示同步刷新
    const onPersonaSaved = (event: Event) => {
      const detail = (event as CustomEvent<{ markdown?: string }>).detail;
      if (typeof detail?.markdown === "string") {
        setGlobalPersona(detail.markdown);
        setGlobalPersonaLoaded(true);
      }
    };
    window.addEventListener("whale:persona-saved", onPersonaSaved);
    fetchWithToken(getApiBase() + "/behavior")
      .then((response) => response.json())
      .then((data: Record<string, number>) => {
        if (!cancelled) setGlobalBehavior(data ?? {});
      })
      .catch(() => undefined);
    fetchWithToken(getApiBase() + "/persona")
      .then((response) => response.json())
      .then((data: { markdown?: string }) => {
        if (cancelled) return;
        setGlobalPersona(typeof data.markdown === "string" ? data.markdown : "");
        setGlobalPersonaLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setGlobalPersonaLoaded(false);
      });
    api
      .deco()
      .then((data) => {
        if (!cancelled) setGlobalAvatarId(data.avatars?.dsh ?? "");
      })
      .catch(() => undefined);
    api
      .voiceOptions()
      .then((data) => {
        if (cancelled) return;
        setVoiceItems(Array.isArray(data.voices) ? data.voices : []);
        setVoicePluginOnline(typeof data.pluginOnline === "boolean" ? data.pluginOnline : null);
      })
      .catch(() => {
        if (!cancelled) setVoiceItems([]);
      });
    return () => {
      cancelled = true;
      window.removeEventListener("whale:persona-saved", onPersonaSaved);
    };
  }, []);

  /** 能选的音色：只列本机真有、且权重可用的；当前存的值即使读不到也保留，免得保存时被悄悄丢掉 */
  const voiceChoices = (engine?: "rvc" | "gpt") =>
    (voiceItems ?? []).filter((item) => item.available !== false && (!engine || item.engine === engine));
  const withCurrentVoice = (list: VoiceItem[], current?: string): VoiceItem[] => {
    if (!current || list.some((item) => item.id === current)) return list;
    return [{ id: current, engine: "rvc", name: "当前：" + current + "（未检测到）", available: false }, ...list];
  };

  const globalOf = (key: string, fallback: number) => Number(globalBehavior[key] ?? fallback);

  const personaOver = persona.length > PERSONA_MAX;

  const globalHint = globalPersonaLoaded
    ? globalPersona.trim()
      ? "留空 = 跟随全局人格（全局当前 " + globalPersona.length + " 字）；也可以上传 .md、下载参考模板或用人格选择题生成。"
      : "留空 = 跟随全局人格（全局当前没有单独设置人格）；也可以上传 .md、下载参考模板或用人格选择题生成。"
    : "留空 = 跟随全局人格；也可以上传 .md、下载参考模板或用人格选择题生成。";

  const save = async () => {
    if (busy || avatarBusy) return;
    if (personaOver) {
      onToast("人格卡最多 " + PERSONA_MAX + " 字，请先删减（当前 " + persona.length + " 字）");
      return;
    }
    setBusy(true);
    try {
      const cleanVoice: { mode?: "rvc" | "gpt"; id?: string; coverId?: string } = {};
      if (voice.mode) cleanVoice.mode = voice.mode;
      if (voice.id?.trim()) cleanVoice.id = voice.id.trim();
      if (voice.coverId?.trim()) cleanVoice.coverId = voice.coverId.trim();
      const result = await api.updateConversation(conversation.id, {
        title: title.trim() || "AI 会话",
        role: role.trim(),
        behavior,
        voice: cleanVoice,
        persona: persona,
        language: conversationLanguage({ language }),
        relationship: relationship.trim().slice(0, RELATIONSHIP_MAX),
        avatarMediaId: avatarMediaId.trim(),
        autoTranslate,
      });
      const next = result.conversation;
      onSaved({
        ...next,
        // 旧主机可能不回传新字段：把刚保存的值补上，避免界面回退
        persona: next.persona ?? persona,
        language: next.language ?? conversationLanguage({ language }),
        relationship: next.relationship ?? relationship.trim().slice(0, RELATIONSHIP_MAX),
        avatarMediaId: next.avatarMediaId ?? avatarMediaId.trim(),
        autoTranslate: next.autoTranslate ?? autoTranslate,
      });
      onToast("本对话设置已保存，下一条消息就按新的来");
      onClose();
    } catch (error) {
      onToast(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="backdrop p14-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div
        className="dialog p14-dialog p14-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="p14-edit-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head p14-head">
          <div className="p14-head-main">
            <div className="dialog-title" id="p14-edit-title">
              本对话设置
            </div>
            <div className="p14-subtitle">只影响这个 AI 对话；没单独设的跟着「设置」里的全局值，保存后下一条消息生效</div>
          </div>
          <button
            type="button"
            className="icon-btn p14-close"
            onClick={() => { if (!busy) onClose(); }}
            disabled={busy}
            aria-label="关闭"
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="dialog-body p14-body" ref={bodyRef}>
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
              placeholder="比如：小满、阿澈"
              onChange={(event) => setTitle(event.target.value)}
            />
            <div className="p14-field-hint">显示在会话列表和聊天顶部；留空保存为「AI 会话」。</div>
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
          />

          <div className="p14-section">
            <PersonaEditor
              value={persona}
              onChange={setPersona}
              onToast={onToast}
              title="人格卡（本对话）"
              hint={globalHint}
              name={title}
              relationship={relationship}
              onQuizResult={(result) => {
                if (result.name) setTitle(result.name);
                if (result.relationship) setRelationship(result.relationship.slice(0, RELATIONSHIP_MAX));
              }}
            />
            <div className="p14-persona-foot">
              <span className="p14-field-hint">
                留空保存 = 改回跟随全局人格。人格卡变化后，下一条消息起会按新人格重建会话；聊天记录保留。
              </span>
              {onEditGlobal ? (
                <button type="button" className="btn p14-mini-btn" onClick={onEditGlobal} disabled={busy}>
                  改全局人格
                </button>
              ) : null}
            </div>
          </div>

          <div className="field p14-legacy-role">
            <label htmlFor={roleId}>旧版短人设（兼容保留，每轮追加）</label>
            <textarea
              id={roleId}
              value={role}
              onChange={(event) => setRole(event.target.value)}
              style={{ minHeight: 66, fontSize: 12.5 }}
              placeholder="旧版本「本对话人设」那一栏：每轮追加的短设定；留空即可，新对话建议用上面的人格卡。"
            />
            <div className="p14-field-hint">
              写在这里的每轮都会带上，改完下一句就生效；旧的短人设仍保留，不会被新人格卡覆盖。
            </div>
          </div>

          <div className="p14-section">
            <div className="dress-title p14-section-title">拟人行为</div>
            <div className="p14-field-hint p14-section-hint">
              每个旋钮都能单独给这个对话设值；点「跟随全局」恢复成应用设置里的值
            </div>
            <div className="p14-behavior-grid">
              {BEHAVIOR_FIELDS.map((field) => {
                const overridden = behavior[field.key] !== undefined;
                const raw = overridden ? behavior[field.key] : globalOf(field.key, field.fallback);
                const shown = round2(raw * field.scale);
                const globalShown = round2(globalOf(field.key, field.fallback) * field.scale);
                return (
                  <div className="field" key={field.key} style={{ gap: 4 }}>
                    <label style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                      <span>{field.label}</span>
                      <span className="hint" style={{ textAlign: "right" }}>
                        {overridden ? "本对话" : "全局 " + globalShown + " " + field.unit}
                      </span>
                    </label>
                    <div className="p14-slider-row">
                      <input
                        type="number"
                        value={shown}
                        disabled={!overridden}
                        min={field.min}
                        max={field.max}
                        step={field.step}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (!Number.isFinite(next)) return;
                          setBehavior((current) => ({
                            ...current,
                            [field.key]: Math.min(field.max, Math.max(field.min, next / field.scale)),
                          }));
                        }}
                        style={{ padding: "6px 9px", fontSize: 12.5, opacity: overridden ? 1 : 0.55 }}
                      />
                      <button
                        type="button"
                        className={"btn" + (overridden ? "" : " primary")}
                        style={{ padding: "5px 9px", fontSize: 11, minWidth: 72 }}
                        onClick={() => {
                          if (overridden) {
                            setBehavior((current) => {
                              const next = { ...current };
                              delete next[field.key];
                              return next;
                            });
                          } else {
                            setBehavior((current) => ({
                              ...current,
                              [field.key]: globalOf(field.key, field.fallback),
                            }));
                          }
                        }}
                      >
                        {overridden ? "跟随全局" : "单独设置"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="p14-section">
            <div className="dress-title p14-section-title">语音</div>
            <div className="p14-voice-row">
              <div className="field" style={{ flex: 1 }}>
                <label>说话模式</label>
                <select
                  value={voice.mode ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    setVoice((current) => {
                      // 切换引擎时把不属于新引擎的音色清掉，避免保存一个用不了的值
                      const nextId =
                        current.id && (value === "" ? true : voiceItems?.find((item) => item.id === current.id)?.engine === value)
                          ? current.id
                          : undefined;
                      return {
                        ...current,
                        mode: value === "" ? undefined : (value as "rvc" | "gpt"),
                        id: nextId,
                      };
                    });
                  }}
                  style={{ padding: "6px 9px", fontSize: 12.5 }}
                >
                  <option value="">跟随全局</option>
                  <option value="gpt">GPT（质量好、慢）</option>
                  <option value="rvc">RVC（快）</option>
                </select>
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>说话音色</label>
                <select
                  value={voice.id ?? ""}
                  disabled={voiceItems === null || (voiceItems.length === 0 && !voice.id)}
                  onChange={(event) => setVoice((current) => ({ ...current, id: event.target.value || undefined }))}
                  style={{ padding: "6px 9px", fontSize: 12.5 }}
                >
                  <option value="">跟随全局</option>
                  {voiceItems === null && (
                    <option value="" disabled>
                      正在读取本机音色…
                    </option>
                  )}
                  {voiceItems !== null && voiceChoices(voice.mode).length === 0 && (
                    <option value="" disabled>
                      {voiceItems.length === 0 ? "未检测到声音插件" : "这个模式没有可用音色"}
                    </option>
                  )}
                  {withCurrentVoice(voiceChoices(voice.mode), voice.id).map((item) => (
                    <option key={item.engine + ":" + item.id} value={item.id} disabled={!item.available}>
                      {(voice.mode ? "" : item.engine === "gpt" ? "GPT · " : "RVC · ") + item.name}
                      {item.available ? "" : "（不可用）"}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>翻唱音色</label>
                <select
                  value={voice.coverId ?? ""}
                  disabled={voiceItems === null || (voiceItems.length === 0 && !voice.coverId)}
                  onChange={(event) => setVoice((current) => ({ ...current, coverId: event.target.value || undefined }))}
                  style={{ padding: "6px 9px", fontSize: 12.5 }}
                >
                  <option value="">跟随全局</option>
                  {voiceItems === null && (
                    <option value="" disabled>
                      正在读取本机音色…
                    </option>
                  )}
                  {voiceItems !== null && voiceChoices("rvc").length === 0 && (
                    <option value="" disabled>
                      {voiceItems.length === 0 ? "未检测到声音插件" : "没有可用的 RVC 音色"}
                    </option>
                  )}
                  {withCurrentVoice(voiceChoices("rvc"), voice.coverId).map((item) => (
                    <option key={item.engine + ":" + item.id} value={item.id} disabled={!item.available}>
                      {item.name}
                      {item.available ? "" : "（不可用）"}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="p14-field-hint p14-voice-hint">
              {voiceItems === null
                ? "正在从本机读取音色…"
                : voiceItems.length === 0
                  ? "没检测到声音插件：先装 dsh-voice-studio 并重启 DSH Desktop，这里才会出现可选音色。音色模型不会上传，装了什么才能选什么。"
                  : (voicePluginOnline === false ? "DSH 插件离线，下面是上次读到的音色。" : "") +
                    "音色列表取自本机 dsh-voice-studio，模型不会上传。"}
            </div>
          </div>
        </div>

        <div className="dialog-foot p14-foot">
          <span className="p14-foot-note">保存后下一条消息起生效；聊天记录保留</span>
          <button type="button" className="btn" onClick={() => { if (!busy) onClose(); }} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || avatarBusy || personaOver}
            onClick={() => void save()}
            title={personaOver ? "人格卡超出 " + PERSONA_MAX + " 字上限" : undefined}
          >
            {busy ? "保存中…" : avatarBusy ? "头像上传中…" : personaOver ? "超出字数" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}