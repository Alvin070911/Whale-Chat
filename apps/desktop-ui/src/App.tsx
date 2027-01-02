import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, exportChatHistory, mediaUrl, readMediaBytes, setApiBase, subscribe , setApiToken } from "./api";
import type {
  CalendarDueBatch,
  CalendarItem,
  CalendarKind,
  ConversationInfo,
  DeepSeekStatus,
  Health,
  PairingState,
  Prefs,
  ReminderOpenPayload,
  State,
  TaskInfo,
  TranslationEvent,
  TranslationState,
  WhaleMessage,
} from "./types";
import { Shell, type Tab } from "./components/Shell";
import { ContactList, ConversationList, MeEntries, MomentDetail, MomentList } from "./components/Panes";
import QRCode from "qrcode";
import SpaceView, { NotifyPanel } from "./components/SpaceView";
import SpaceHome from "./components/SpaceHome";
import CalendarSide from "./components/CalendarSide";
import CalendarPage from "./components/CalendarPage";
import CalendarItemDialog, { type CalendarEditorState } from "./components/CalendarItemDialog";
import ReminderHost from "./components/ReminderHost";
import { KIND_LABEL, isValidDateStr, reminderBatchSummary, todayStr } from "./calendar-util";
import MessageList from "./components/MessageList";
import Composer from "./components/Composer";
import { TaskBar } from "./components/TaskBar";
import { ChatBackground } from "./deco/ChatBackground";
import { normalizeDecoDoc, type DecoCatalog, type DecorationDoc, type DecoSelection } from "./deco/model";
import { avatarUrlOf, conversationAvatarUrl, cropSquareJpeg } from "./deco/avatar";
import { AvatarPhoto } from "./deco/AvatarPhoto";
import { PersonaDialog } from "./components/PersonaDialog";
import { setMotionPref, useReducedMotion } from "./motion";
import { normalizeThemeMode, resolveTheme } from "./theme";
import PairingDialog from "./components/PairingDialog";
import SettingsDialog from "./components/SettingsDialog";
import ConversationDialog from "./components/ConversationDialog";
import NewAIConversationDialog from "./components/NewAIConversationDialog";
import ChatSettingsDialog from "./components/ChatSettingsDialog";
import { DeepSeekStatusBadge, DeepSeekStatusBanner } from "./components/DeepSeekStatus";
import { ChatIcon, CheckAllIcon, ChevronLeft, CloseIcon, DownloadIcon, QrIcon, SearchIcon, SettingsIcon, TrashIcon, UserIcon } from "./Icons";
import { buildExportArtifacts, type ExportArtifact, type ExportFormat } from "./export";
import ExportDialog from "./components/ExportDialog";
import { WhaleLogo } from "./Icons";
import { previewText } from "./format";
import { ConfirmHost, askConfirm } from "./confirm";
import {
  autoTranslateOn,
  canTranslateMessage,
  conversationLanguage,
  isForeignAIConversation,
  languageName,
  relationshipLabel,
} from "./conversation-options";

/** 把命中的关键词包成高亮片段。 */
function highlight(text: string, query: string): React.ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const target = needle.toLowerCase();
  const parts: React.ReactNode[] = [];
  let index = 0;
  let hit = lower.indexOf(target);
  let key = 0;
  while (hit >= 0) {
    if (hit > index) parts.push(text.slice(index, hit));
    parts.push(
      <mark key={key++} className="search-mark">
        {text.slice(hit, hit + needle.length)}
      </mark>,
    );
    index = hit + needle.length;
    hit = lower.indexOf(target, index);
  }
  if (index < text.length) parts.push(text.slice(index));
  return parts.length ? parts : text;
}


type Dialog = "pair" | "settings" | "new" | null;

/** 会话列表按 id 去重：旧版本点一次新建会在本地再 append 一遍，列表里会出现两个一样的。 */
function dedupeConversations(list: ConversationInfo[] | undefined | null): ConversationInfo[] {
  const seen = new Set<string>();
  const next: ConversationInfo[] = [];
  for (const item of list ?? []) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    next.push(item);
  }
  return next;
}

function exportFormatLabel(format: ExportFormat): string {
  if (format === "zip") return "ZIP";
  if (format === "markdown") return "Markdown";
  return "长图";
}

function exportSaveFilters(format: ExportFormat): { name: string; extensions: string[] }[] {
  if (format === "zip") return [{ name: "ZIP 压缩包", extensions: ["zip"] }];
  if (format === "markdown") return [{ name: "Markdown 文件", extensions: ["md"] }];
  return [{ name: "PNG 图片", extensions: ["png"] }];
}

/** 保存导出产物：Electron 走系统保存对话框；浏览器调试环境退回 Blob 下载。 */
async function saveExportArtifact(artifact: ExportArtifact): Promise<boolean> {
  const bridge = typeof window !== "undefined" ? window.whale : undefined;
  if (bridge?.saveFile) {
    return bridge.saveFile({ name: artifact.name, data: artifact.data, filters: exportSaveFilters(artifact.format) });
  }
  if (typeof document === "undefined") return false;
  const copy = new Uint8Array(artifact.data.byteLength);
  copy.set(artifact.data);
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: artifact.mime }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = artifact.name;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
  return true;
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  /** DeepSeek 官方服务状态（主机 /deepseek-status 缓存 + SSE 推送） */
  const [deepSeekStatus, setDeepSeekStatus] = useState<DeepSeekStatus | null>(null);
  const [deepSeekRefreshing, setDeepSeekRefreshing] = useState(false);
  const [conversations, setConversations] = useState<ConversationInfo[]>([]);
  const [messages, setMessages] = useState<WhaleMessage[]>([]);
  /** 日历：选中的日期（左侧月历、主区、提醒定位共用） */
  const [calendarDate, setCalendarDate] = useState<string>(() => todayStr());
  /** 新建/编辑弹窗（全局：左栏「接下来/待办」与主区都能打开） */
  const [editor, setEditor] = useState<CalendarEditorState | null>(null);
  /** 到点/错过的提醒批次队列（全局提醒弹窗按批次显示） */
  const [dueBatches, setDueBatches] = useState<CalendarDueBatch[]>([]);
  const [latest, setLatest] = useState<Record<string, WhaleMessage>>({});
  /** 删消息后合并刷新状态，别一条一个请求 */
  const deleteTimer = useRef<number | null>(null);
  const [typing, setTyping] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>({});
  const [pairing, setPairing] = useState<PairingState | null>(null);
  const [unreadByChat, setUnreadByChat] = useState<Record<string, number>>({});
  const [failedSends, setFailedSends] = useState<{ id: string; chatId: string; text: string }[]>([]);
  const [dshPlugin, setDshPlugin] = useState<{
    installed: boolean;
    enabled: boolean;
    updateAvailable?: boolean;
    bundledVersion?: string;
    installedVersion?: string | null;
  } | null>(null);
  const [pluginBannerDismissed, setPluginBannerDismissed] = useState(false);
  /** 已把新版插件文件复制进 DSH profile；DSH Desktop 需重启才会加载新代码 */
  const [pluginNeedsRestart, setPluginNeedsRestart] = useState(false);
  const [shotTab, setShotTab] = useState<"look" | "deco" | "ai" | "notify" | "calendar" | undefined>(undefined);
  const [pluginInstalling, setPluginInstalling] = useState(false);
  const [active, setActive] = useState("chat");
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );
  useEffect(() => {
    const media = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
    if (!media) return;
    const onChange = () => setSystemDark(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  const themeMode = normalizeThemeMode(prefs.themeMode);
  const resolvedTheme = resolveTheme(themeMode, systemDark);
  useEffect(() => {
    const root = document.documentElement;
    if (prefs.imageMaxWidth) root.style.setProperty("--image-max-width", prefs.imageMaxWidth + "px");
    if (prefs.stickerSize) root.style.setProperty("--sticker-size", prefs.stickerSize + "px");
    if (prefs.spaceImageMax) root.style.setProperty("--space-image-max", prefs.spaceImageMax + "px");
  }, [prefs.imageMaxWidth, prefs.stickerSize]);
  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent).detail as Prefs | undefined;
      if (detail) {
        prefsRef.current = detail;
        setPrefs(detail);
      }
    };
    window.addEventListener("whale:prefs", onChange);
    return () => window.removeEventListener("whale:prefs", onChange);
  }, []);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [personaFor, setPersonaFor] = useState<string | null>(null);
  /** 普通会话（电脑↔手机）自己的设置 */
  const [chatSettingsFor, setChatSettingsFor] = useState<string | null>(null);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [spaceOpen, setSpaceOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("chat");
  const [contactId, setContactId] = useState<string | null>(null);
  const [momentId, setMomentId] = useState<string | null>(null);
  const [spacePage, setSpacePage] = useState<"moments" | "album" | "guestbook" | "notify" | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [version, setVersion] = useState("0.2.0");
  const [pinned, setPinned] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("whale.pinned") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const [muted, setMuted] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("whale.muted") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const [menu, setMenu] = useState<{ x: number; y: number; chatId: string } | null>(null);
  const [myQr, setMyQr] = useState<string | null>(null);
  const [nickname, setNickname] = useState(() => localStorage.getItem("whale.nickname") ?? "我");
  const [signature, setSignature] = useState(() => localStorage.getItem("whale.signature") ?? "");
  const [profileEditing, setProfileEditing] = useState(false);
  const [trayMuted, setTrayMuted] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [deco, setDeco] = useState<{
    self: DecorationDoc | null;
    peer: DecorationDoc | null;
    byUser: Record<string, DecorationDoc | null>;
  }>({ self: null, peer: null, byUser: {} });
  const [avatars, setAvatars] = useState<Record<string, string>>({});
  const peerUserId = deco.peer?.user_id ?? null;
  const avatarFor = (item: ConversationInfo) => conversationAvatarUrl(item, avatars, peerUserId);
  const [decoCatalog, setDecoCatalog] = useState<DecoCatalog | null>(null);
  const [decoSelection, setDecoSelection] = useState<DecoSelection | null>(null);
  const [flyTarget, setFlyTarget] = useState<{ id: string; from: { x: number; y: number } } | null>(null);
  const pendingFly = useRef<{ x: number; y: number } | null>(null);
  const shrunkRef = useRef<Set<string>>(new Set());
  const reducedMotion = useReducedMotion();
  const [replyTo, setReplyTo] = useState<{ id: string; who: string; text: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  /** 多选删除：进模式后点气泡勾选，底部条一次删掉 */
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /** Shift 连选的锚点：上一次点过的那条 */
  const lastPickedRef = useRef<string | null>(null);
  /** 导出聊天记录的小菜单 */
  const [exportOpen, setExportOpen] = useState(false);
  /** v2.1.0 #4：导出弹窗多选格式；busy 时显示进度并禁用关闭 */
  const [exportBusy, setExportBusy] = useState(false);
  const [exportProgress, setExportProgress] = useState("");
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportWarning, setExportWarning] = useState<string | null>(null);
  /** 防止同一帧连点「导出」重复启动两次导出 */
  const exportRunningRef = useRef(false);
  /** 从搜索结果点进来时要定位并闪一下的那条消息 */
  const [focusId, setFocusId] = useState<string | null>(null);
  /** 正在编辑的消息 */
  const [editTarget, setEditTarget] = useState<WhaleMessage | null>(null);
  const [editDraft, setEditDraft] = useState("");
  /** 右键菜单 */
  const [msgMenu, setMsgMenu] = useState<{ message: WhaleMessage; x: number; y: number } | null>(null);
  const [searchResults, setSearchResults] = useState<WhaleMessage[] | null>(null);
  /** v1.4 #5：当前会话的译文状态（messageId → pending/ready/error）；切会话/语言变化时重拉 */
  const [translations, setTranslations] = useState<Record<string, TranslationState>>({});
  /** 译文代次：切会话/语言变化时 +1，用来丢弃旧语言/旧会话迟到的请求结果与 SSE */
  const translationEpoch = useRef(0);
  /** 当前会话语言最新值（SSE 回调里过滤旧 target 的迟到译文事件） */
  const activeLanguageRef = useRef("zh");
  const [stickerIds, setStickerIds] = useState<Set<string>>(new Set());
  /** 表情包增删后 +1，输入框面板会跟着重拉 */
  const [stickerVersion, setStickerVersion] = useState(0);
  const handleStickersChanged = useCallback(() => {
    setStickerVersion((value) => value + 1);
    // 只加不减：删掉的表情包，历史消息还要照常按表情包渲染
    api
      .stickers()
      .then((list) =>
        setStickerIds((current) => new Set([...current, ...list.map((item) => item.mediaId)])),
      )
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    api
      .stickers()
      .then((list) => setStickerIds(new Set(list.map((item) => item.mediaId))))
      .catch(() => undefined);
  }, []);
  const activeRef = useRef("chat");
  const toastTimer = useRef<number | null>(null);
  /** SSE 回调里读最新的 prefs（提醒弹窗 / 系统通知开关） */
  const prefsRef = useRef<Prefs>({});
  /** 日历/日记刷新合并：事件与本地操作在 120ms 内只拉一次，避免刷新风暴 */
  const refreshTimer = useRef<number | null>(null);

  /** 刚删掉一批消息：10 秒内可以在消息列表下方点「撤销」 */
  const [recentDelete, setRecentDelete] = useState<{ ids: string[]; text: string } | null>(null);
  const recentDeleteTimer = useRef<number | null>(null);

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  /** 手动刷新 DeepSeek 服务状态：走主机强制刷新；失败只提示，不影响聊天 */
  const refreshDeepSeekStatus = useCallback(async () => {
    if (deepSeekRefreshing) return;
    setDeepSeekRefreshing(true);
    try {
      const next = await api.refreshDeepseekStatus();
      setDeepSeekStatus(next);
      if (next.error) showToast("服务状态刷新失败：" + next.error);
    } catch (error) {
      showToast("刷新服务状态失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setDeepSeekRefreshing(false);
    }
  }, [deepSeekRefreshing, showToast]);

  // 完整恢复确认后会自动重启并重新加载页面；设置页在 reload 前留下此标记，这里提示一次。
  useEffect(() => {
    try {
      if (sessionStorage.getItem("whale.restoreDone") === "1") {
        sessionStorage.removeItem("whale.restoreDone");
        showToast("数据恢复完成，当前已切换为备份内容");
      }
    } catch {
      // sessionStorage 不可用时忽略
    }
  }, [showToast]);

  /**
   * 拉当前会话的有效译文（主机已按当前语言/方向过滤，旧缓存不返回）。
   * 合并时保留加载期间刚到的 pending，避免 SSE pending 被响应覆盖丢掉；其余以主机为准。
   */
  const loadTranslations = useCallback(async (chatId: string) => {
    const since = Date.now();
    try {
      const data = await api.translations(chatId);
      if (activeRef.current !== chatId) return;
      setTranslations((current) => {
        const next: Record<string, TranslationState> = {};
        for (const record of data.translations ?? []) {
          if (record.chatId && record.chatId !== chatId) continue;
          next[record.messageId] = {
            status: "ready",
            lang: record.lang,
            text: record.text,
            sourceLang: record.sourceLang,
            createdAt: record.createdAt,
          };
        }
        for (const [messageId, state] of Object.entries(current)) {
          if (next[messageId]) continue;
          // 响应回来前刚到的 SSE 结果（pending / 刚完成的 ready）优先保留，避免被旧快照盖掉
          if (state.status === "pending") next[messageId] = state;
          else if (state.status === "ready" && state.createdAt && state.createdAt >= since) next[messageId] = state;
        }
        return next;
      });
    } catch {
      // 拉不到译文不影响聊天（旧主机没有 /translations 时静默）
    }
  }, []);

  /** 消息被删除/编辑、译文作废时，把这些消息的译文从界面移除。 */
  const dropTranslations = useCallback((messageIds: string[]) => {
    setTranslations((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of messageIds) {
        if (next[id] !== undefined) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  /** 右键「翻译 / 重新翻译」：手动请求主机；结果由响应 + SSE translation 共同更新。 */
  const translateMessage = useCallback(
    async (message: WhaleMessage, force = false) => {
      const chatId = message.chatId;
      const epoch = translationEpoch.current;
      setTranslations((current) => {
        const previous = current[message.id];
        if (previous?.status === "pending") return current;
        return {
          ...current,
          [message.id]: { ...(previous ?? {}), status: "pending", error: undefined },
        };
      });
      try {
        const result = await api.translateMessage(message.id, force);
        // 等响应期间切了会话或改了语言：旧 target 的结果直接丢弃
        if (activeRef.current !== chatId || translationEpoch.current !== epoch) return;
        if (result.skipped) {
          // 已是中文/纯符号等无需翻译：撤掉刚挂上的 pending，不留一个永远转圈的块
          setTranslations((current) => {
            const previous = current[message.id];
            if (!previous || previous.status !== "pending") return current;
            const next = { ...current };
            if (previous.text) next[message.id] = { ...previous, status: "ready", error: undefined };
            else delete next[message.id];
            return next;
          });
          showToast("这条消息不需要翻译");
          return;
        }
        if (result.translation) {
          const record = result.translation;
          setTranslations((current) => ({
            ...current,
            [message.id]: {
              status: "ready",
              lang: record.lang,
              text: record.text,
              sourceLang: record.sourceLang,
              createdAt: record.createdAt,
            },
          }));
        } else if (result.pending) {
          setTranslations((current) => ({
            ...current,
            [message.id]: { ...(current[message.id] ?? {}), status: "pending", error: undefined },
          }));
        }
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : "翻译失败";
        if (activeRef.current === chatId && translationEpoch.current === epoch) {
          setTranslations((current) => ({
            ...current,
            [message.id]: { ...(current[message.id] ?? {}), status: "error", error: detail },
          }));
        }
        showToast(detail || "翻译失败");
      }
    },
    [showToast],
  );

  /** 合并刷新：日历/日记事件与本地写操作在 120ms 内只触发一次重新拉取 */
  const bumpRefresh = useCallback((delay = 120) => {
    if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      setRefreshKey((value) => value + 1);
    }, delay);
  }, []);

  useEffect(
    () => () => {
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    },
    [],
  );

  // prefs 变了同步给 ref：SSE 回调里要读最新的提醒开关
  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);

  /** 提醒弹窗：右上关闭只收起当前批次，不完成条目 */
  const dismissDueBatch = useCallback((batchId: string) => {
    setDueBatches((current) => current.filter((one) => one.batchId !== batchId));
  }, []);

  /** 提醒弹窗：某条「知道了 / 稍后」成功后从当前批次移除；批次空了就收起 */
  const removeDueItems = useCallback((batchId: string, itemIds: string[]) => {
    const removing = new Set(itemIds);
    setDueBatches((current) =>
      current
        .map((batch) =>
          batch.batchId === batchId
            ? { ...batch, items: batch.items.filter((item) => !removing.has(item.id)) }
            : batch,
        )
        .filter((batch) => batch.items.length > 0),
    );
  }, []);

  const togglePin = useCallback((id: string) => {
    setPinned((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
      try {
        localStorage.setItem("whale.pinned", JSON.stringify(next));
      } catch {
        // 存不了就本次有效
      }
      return next;
    });
  }, []);

  const toggleMute = useCallback((id: string) => {
    setMuted((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
      try {
        localStorage.setItem("whale.muted", JSON.stringify(next));
      } catch {
        // 存不了就本次有效
      }
      return next;
    });
  }, []);

  const showUndoBar = useCallback((ids: string[], text: string) => {
    setRecentDelete({ ids, text });
    if (recentDeleteTimer.current) window.clearTimeout(recentDeleteTimer.current);
    recentDeleteTimer.current = window.setTimeout(() => setRecentDelete(null), 10_000);
  }, []);

  const [tasks, setTasks] = useState<TaskInfo[]>([]);

  const applySnapshot = useCallback((snapshot: State) => {
    setTasks(snapshot.tasks ?? []);
    setHealth(snapshot.health);
    setConversations(dedupeConversations(snapshot.conversations));
    prefsRef.current = snapshot.prefs ?? {};
    setPrefs(snapshot.prefs ?? {});
    setPairing(snapshot.pairing);
    setUnreadByChat(snapshot.unreadByChat ?? {});
    setTyping(snapshot.typing);
    const map: Record<string, WhaleMessage> = {};
    for (const message of snapshot.messages) map[message.chatId] = message;
    setLatest(map);
  }, []);

  const loadChat = useCallback(async (chatId: string) => {
    const history = await api.history(chatId, 500);
    setMessages(history.messages);
    if (chatId === "chat") {
      const maxSeq = history.messages.reduce((max, item) => Math.max(max, item.seq), 0);
      if (maxSeq > 0) api.read(maxSeq).catch(() => undefined);
    }
  }, []);

  /**
   * 老版本上传的头像可能是几 MB 的原图（手机端会拉十几 MB，桌面端解码也吃力）。
   * 这里发现超过 512KB 的就地重裁成 256 再回写，一次修好，两端都受益。
   */
  const shrinkLegacyAvatars = useCallback(async (current: Record<string, string>) => {
    for (const [owner, mediaId] of Object.entries(current)) {
      if (shrunkRef.current.has(mediaId)) continue;
      shrunkRef.current.add(mediaId);
      try {
        const response = await fetch(mediaUrl(mediaId));
        if (!response.ok) continue;
        const blob = await response.blob();
        if (blob.size <= 512 * 1024) continue;
        const cropped = await cropSquareJpeg(new Uint8Array(await blob.arrayBuffer()));
        const uploaded = await api.upload(cropped, "avatar.jpg", "image/jpeg");
        const result = await api.setAvatar(owner, uploaded.id);
        setAvatars(result.avatars);
      } catch {
        // 压不动就算了，不影响渲染（渲染端会缩略图兜底）
      }
    }
  }, []);

  /** 拉一次装扮（自己 + 对端）以及目录/选择，供设置页和渲染共用。 */
  const loadDeco = useCallback(async () => {
    try {
      const data = await api.deco();
      const byUser: Record<string, DecorationDoc | null> = {};
      for (const [key, value] of Object.entries(data.byUser ?? {})) {
        byUser[key] = normalizeDecoDoc(value);
      }
      setDeco({
        self: normalizeDecoDoc(data.self),
        peer: normalizeDecoDoc(data.peer),
        byUser,
      });
      setAvatars(data.avatars ?? {});
      void shrinkLegacyAvatars(data.avatars ?? {});
      setDecoCatalog(data.catalog);
      setDecoSelection(data.selection);
    } catch {
      // 装扮拉不到不影响聊天（3.6：装扮加载永不允许阻塞消息渲染）
    }
  }, []);

  useEffect(() => {
    // 截图专用：?shot=pair|deco|persona|space|diary|calendar 直接落到对应界面
    const query = new URLSearchParams(location.search);
    const shot = query.get("shot");
    if (shot === "pair") setDialog("pair");
    if (shot === "deco") { setTab("settings"); setShotTab("deco"); }
    if (shot === "space") setTab("moments");
    // 原「日记」页已并入日历：?shot=diary 与 ?shot=calendar 都落到日历 tab，可带 ?date=YYYY-MM-DD
    if (shot === "diary" || shot === "calendar") {
      setTab("calendar");
      const dateParam = query.get("date");
      if (dateParam && isValidDateStr(dateParam)) setCalendarDate(dateParam);
    }
    if (shot === "convsettings") setPersonaFor("ai:default");
    if (shot === "new") setDialog("new");
    if (shot === "persona") setPersonaOpen(true);
    if (shot === "select") setSelecting(true);
    if (shot === "ai") { setTab("settings"); setShotTab("ai"); }
    if (shot === "calendar-settings") { setTab("settings"); setShotTab("calendar"); }
  }, []);

  useEffect(() => {
    window.whale?.apiToken?.().then((token: string) => setApiToken(token ?? "")).catch(() => undefined);

    window.whale?.info().then((info) => setVersion(info.version)).catch(() => undefined);
  }, []);

  useEffect(() => {
    QRCode.toDataURL("whalechat://me", { margin: 1, width: 220, color: { dark: "#1b1d24", light: "#ffffff" } })
      .then(setMyQr)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const first = await window.whale?.dshPlugin("status");
        let status = first?.status;
        // 升级鲸聊后，DSH profile 里已安装的插件可能还是旧代码（同版本号也算旧）。
        // 已安装时自动把当前安装包内置的新插件文件同步过去，并提示重启 DSH Desktop。
        if (status?.installed && status.updateAvailable) {
          const installed = await window.whale?.dshPlugin("install");
          if (installed?.ok) {
            const refreshed = await window.whale?.dshPlugin("status");
            status = refreshed?.status ?? status;
            setPluginNeedsRestart(true);
            showToast("DSH 插件已更新，请重启 DSH Desktop 后生效");
          } else {
            showToast("DSH 插件更新失败：" + (installed?.reason ?? ""));
          }
        }
        if (status) setDshPlugin(status);
      } catch {
        // 检测失败不影响聊天
      }
    })();
  }, [showToast]);

  // 如果更新插件时 DSH 没在线，后续它启动/重连即已加载新插件，不必再提示重启。
  const lastPluginOnlineRef = useRef<boolean | null>(null);
  useEffect(() => {
    const online = health?.pluginOnline === true;
    const prev = lastPluginOnlineRef.current;
    lastPluginOnlineRef.current = online;
    if (pluginNeedsRestart && prev === false && online) setPluginNeedsRestart(false);
  }, [health?.pluginOnline, pluginNeedsRestart]);

  useEffect(() => {
    (async () => {
      // 调试用：浏览器里打开 ?api=http://127.0.0.1:47902 可以连到另一台主机实例
      const override = new URLSearchParams(location.search).get("api");
      let base = override && /^http:\/\/127\.0\.0\.1:\d+$/.test(override) ? override : "http://127.0.0.1:47802";
      if (window.whale && !override) {
        try {
          const info = await window.whale.info();
          base = info.apiBase;
        } catch {
          // 用默认端口
        }
      }
      setApiBase(base);
      try {
        void loadDeco();
        const snapshot = await api.state();
        applySnapshot(snapshot);
        const stored = localStorage.getItem("whale.active") ?? "chat";
        const exists = snapshot.conversations.some((item) => item.id === stored);
        const initial = exists ? stored : "chat";
        setActive(initial);
        activeRef.current = initial;
        const history = await api.history(initial, 500);
        setMessages(history.messages);
        setReady(true);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "连不上主机服务");
      }
    })();
  }, [applySnapshot]);

  // DeepSeek 服务状态：进界面拉一次当前值（首次访问会启动主机后台轮询）；后续更新走 SSE 的 deepseek-status 事件。
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api
      .deepseekStatus()
      .then((next) => {
        if (!cancelled) setDeepSeekStatus(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    return subscribe((event) => {
      const data = event.data as never;
      switch (event.type) {
        case "message": {
          const message = data as unknown as WhaleMessage;
          setLatest((current) => {
            const previous = current[message.chatId];
            if (previous && previous.seq > message.seq) return current;
            return { ...current, [message.chatId]: message };
          });
          if (message.chatId !== activeRef.current && message.sender !== "pc") {
            setUnreadByChat((current) => ({
              ...current,
              [message.chatId]: (current[message.chatId] ?? 0) + 1,
            }));
            // 窗口不在前台或不是当前会话时，弹系统通知
            const mutedChat = (() => {
              try {
                return (JSON.parse(localStorage.getItem("whale.muted") ?? "[]") as string[]).includes(message.chatId);
              } catch {
                return false;
              }
            })();
            if (!trayMuted && !mutedChat) {
              const titleName = message.sender === "dsh" ? "大肥鱼" : "新消息";
              const body =
                message.type === "text"
                  ? (message.payload.text ?? "").slice(0, 60)
                  : message.type === "voice"
                    ? "[语音]"
                    : message.type === "image"
                      ? "[图片]"
                      : "[新消息]";
              void window.whale?.notify({ title: titleName, body, chatId: message.chatId });
            }
          }
          if (message.chatId === activeRef.current && message.sender === "pc") {
            setFailedSends((current) => current.filter((row) => row.text !== message.payload.text));
            const from = pendingFly.current;
            if (from) {
              pendingFly.current = null;
              setFlyTarget({ id: message.id, from });
              window.setTimeout(() => setFlyTarget(null), 900);
            }
          }
          if (message.chatId === activeRef.current) {
            setMessages((current) => {
              const index = current.findIndex((item) => item.id === message.id);
              const next = index >= 0 ? current.map((item, i) => (i === index ? message : item)) : [...current, message];
              next.sort((a, b) => {
                const sa = a.seq === 0 ? Number.MAX_SAFE_INTEGER : a.seq;
                const sb = b.seq === 0 ? Number.MAX_SAFE_INTEGER : b.seq;
                return sa === sb ? a.ts - b.ts : sa - sb;
              });
              return next;
            });
            if (message.sender === "mobile" && message.chatId === "chat") {
              api.read(message.seq).catch(() => undefined);
            }
          }
          break;
        }
        case "ack": {
          const ack = data as unknown as { messageId: string; status: WhaleMessage["status"] };
          setMessages((current) =>
            current.map((item) => (item.id === ack.messageId ? { ...item, status: ack.status } : item)),
          );
          break;
        }
        case "message-delete": {
          const payload = data as unknown as { id: string };
          setMessages((current) => current.filter((item) => item.id !== payload.id));
          dropTranslations([payload.id]);
          setLatest((current) => {
            // 删掉的正好是预览那条：先把预览摘掉，稍后整份状态会重新拉一次
            const stale = Object.keys(current).find((key) => current[key]?.id === payload.id);
            if (!stale) return current;
            const copy = { ...current };
            delete copy[stale];
            return copy;
          });
          if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
          deleteTimer.current = window.setTimeout(() => {
            void api.state().then(applySnapshot).catch(() => undefined);
          }, 260);
          break;
        }
        case "message-edit": {
          const edited = data as unknown as WhaleMessage;
          setMessages((current) => current.map((item) => (item.id === edited.id ? edited : item)));
          setLatest((current) => (current[edited.chatId]?.id === edited.id ? { ...current, [edited.chatId]: edited } : current));
          // 编辑会清掉旧译文（主机随后发 removed，可能按新文本重新自动翻）；这里按主机有效译文对齐一次
          if (edited.chatId === activeRef.current) void loadTranslations(edited.chatId);
          break;
        }
        case "translation": {
          // v1.4 #5：只处理当前打开的会话；切走期间完成的译文由 GET /translations 补回
          const event = data as unknown as TranslationEvent;
          if (!event || !event.messageId || !event.chatId || event.chatId !== activeRef.current) break;
          // 旧语言 target 的迟到事件（如改语言前还在排队的 ja 译文）直接丢弃
          if (event.lang && event.lang !== "zh" && event.lang !== activeLanguageRef.current) break;
          setTranslations((current) => {
            const previous = current[event.messageId];
            if (event.status === "removed") {
              if (!previous) return current;
              const next = { ...current };
              delete next[event.messageId];
              return next;
            }
            const nextState: TranslationState = {
              status: event.status,
              lang: event.lang ?? previous?.lang,
              text: event.status === "ready" ? (event.text ?? previous?.text) : previous?.text,
              sourceLang: event.sourceLang ?? previous?.sourceLang,
              error: event.status === "error" ? (event.error ?? previous?.error ?? "翻译失败") : undefined,
              createdAt: event.createdAt ?? previous?.createdAt,
            };
            return { ...current, [event.messageId]: nextState };
          });
          break;
        }
        case "conversations":
          setConversations(dedupeConversations((data as unknown as { conversations: ConversationInfo[] }).conversations));
          break;
        case "status":
          setHealth(data as unknown as Health);
          break;
        case "deepseek-status":
          setDeepSeekStatus(data as unknown as DeepSeekStatus);
          break;
        case "prefs": {
          // 主机保存设置后广播（不含 DeepSeek 密钥）：手机端改了翻译来源时桌面也立即同步
          const next = (data as { prefs?: Prefs } | undefined)?.prefs;
          if (next) setPrefs(next);
          break;
        }
        case "peer": {
          const payload = data as unknown as { peer: Health["peer"]; phoneOnline: boolean };
          setHealth((current) =>
            current ? { ...current, phoneOnline: payload.phoneOnline, peer: payload.peer } : current,
          );
          break;
        }
        case "typing":
          setTyping(Boolean((data as unknown as { typing: boolean }).typing));
          break;
        case "deco":
          void loadDeco();
          break;
        case "diary":
          bumpRefresh();
          break;
        case "moments":
          // DSH 插件自动发说说 / 空间变化：打开着的空间页跟着重新拉一次
          bumpRefresh();
          break;
        case "calendar":
          bumpRefresh();
          break;
        case "calendar-due": {
          // 主机把本轮到点/错过的条目组成一个批次；按批次排队显示，弹窗/通知都由这里触发
          const batch = data as unknown as CalendarDueBatch;
          if (!batch || !Array.isArray(batch.items) || batch.items.length === 0) break;
          setDueBatches((current) =>
            current.some((one) => one.batchId === batch.batchId) ? current : [...current, batch],
          );
          bumpRefresh(0);
          const prefsNow = prefsRef.current;
          const summary = reminderBatchSummary(batch.items);
          const firstItem = batch.items[0];
          // 应用内提醒：把窗口叫出来（在托盘/最小化也会弹出）；overlay 由 ReminderHost 渲染
          if (prefsNow.calendarPopup !== false) {
            void window.whale
              ?.reminderPopup?.({
                title: batch.missed ? "错过的提醒" : "提醒",
                body: batch.missed ? "有错过的提醒，打开日历看看" : summary.slice(0, 120),
              })
              .catch(() => undefined);
          }
          // Windows 系统通知：静音；错过的提醒不补发系统通知
          if (prefsNow.calendarWindowsNotify !== false && !batch.missed) {
            const notifyTitle =
              batch.items.length > 1 ? "鲸聊 · 提醒" : "鲸聊 · " + (KIND_LABEL[firstItem.kind] ?? "提醒");
            void window.whale
              ?.reminderNotify?.({
                title: notifyTitle,
                body: summary.slice(0, 160),
                date: firstItem.date ?? undefined,
              })
              .catch(() => undefined);
          }
          break;
        }
        case "task": {
          const payload = data as unknown as { task?: TaskInfo; removed?: string };
          if (payload.removed) {
            setTasks((current) => current.filter((item) => item.id !== payload.removed));
            break;
          }
          if (payload.task) {
            const task = payload.task;
            setTasks((current) => {
              const next = current.filter((item) => item.id !== task.id);
              next.push(task);
              return next;
            });
          }
          break;
        }
        case "pairing":
          setPairing((data as unknown as { pairing: PairingState | null }).pairing);
          break;
        default:
          break;
      }
    });
  }, [ready, showToast, loadTranslations, dropTranslations]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    if (prefs.accent) root.style.setProperty("--accent", String(prefs.accent));
    if (prefs.bubbleRadius) root.style.setProperty("--bubble-radius", Number(prefs.bubbleRadius) + "px");
    if (prefs.fontSize) root.style.setProperty("--font-size", Number(prefs.fontSize) + "px");
    const motionPref = (prefs as { motion?: string }).motion;
    setMotionPref(motionPref === "reduced" ? "reduced" : motionPref === "full" ? "full" : "auto");
  }, [prefs, resolvedTheme]);

  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.search(searchQuery.trim());
        setSearchResults(result.messages);
      } catch (error) {
        setSearchResults([]);
        showToast("搜索失败：" + (error instanceof Error ? error.message : String(error)));
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery, showToast]);

  const conversation = useMemo(
    () => conversations.find((item) => item.id === active) ?? null,
    [conversations, active],
  );

  /** 当前会话的对方语言（旧会话/空 = 中文）；仅作依赖用，语言变化时重新拉译文 */
  const activeLanguage = conversationLanguage(conversation);
  activeLanguageRef.current = activeLanguage;
  useEffect(() => {
    if (!ready) return;
    // 切会话或会话语言变化：先清掉上一份译文，再按主机当前有效的译文重拉（旧语言缓存不显示）
    translationEpoch.current += 1;
    setTranslations({});
    void loadTranslations(active);
  }, [ready, active, activeLanguage, loadTranslations]);

  const selectChat = async (id: string) => {
    if (id === activeRef.current) return;
    setSelecting(false);
    setSelectedIds(new Set());
    setActive(id);
    activeRef.current = id;
    localStorage.setItem("whale.active", id);
    setUnreadByChat((current) => ({ ...current, [id]: 0 }));
    setSearchQuery("");
    try {
      await loadChat(id);
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "加载失败");
    }
  };

  useEffect(() => {
    const offNotify = window.whale?.onNotifyOpen((chatId: string) => {
      setTab("chat");
      void selectChat(chatId);
    });
    // 点了系统提醒通知：主进程已把窗口显示/聚焦，这里切到日历并定位到提醒那天
    const offReminder = window.whale?.onReminderOpen((payload: ReminderOpenPayload) => {
      setTab("calendar");
      if (payload?.date && isValidDateStr(payload.date)) setCalendarDate(payload.date);
      bumpRefresh(0);
    });
    const offMuted = window.whale?.onTrayMuted((muted: boolean) => setTrayMuted(muted));
    return () => {
      offNotify?.();
      offReminder?.();
      offMuted?.();
    };
  }, [selectChat, bumpRefresh]);

  // 多选模式下按 Esc 退出
  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelecting(false);
        setSelectedIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);

  const batchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    // 自绘确认框：Electron 里的原生 confirm 在部分会话里根本不弹，点了像没反应
    if (!(await askConfirm("删除选中的 " + ids.length + " 条消息？删掉之后聊天记录里就没有了。", "删除"))) return;
    void runBatchDelete(ids);
  };

  const runBatchDelete = async (ids: string[]) => {
    try {
      const result = await api.batchDelete(ids);
      setMessages((current) => current.filter((item) => !selectedIds.has(item.id)));
      dropTranslations(ids);
      setSelectedIds(new Set());
      setSelecting(false);
      api.state().then(applySnapshot).catch(() => undefined);
      showUndoBar(ids, "已删除 " + (result.removed ?? ids.length) + " 条消息");
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "批量删除失败");
    }
  };

  /**
   * v2.1.0 #4：导出聊天记录。
   * 先从 Host /export 取完整历史（不受界面 500 条缓存限制），再按所选格式生成产物：
   * ZIP（md + 长图 + assets/）、单独 Markdown（内嵌图片）、单独长图；逐个弹出保存位置。
   */
  const handleExport = async (formats: ExportFormat[]) => {
    if (exportBusy || exportRunningRef.current || formats.length === 0) return;
    exportRunningRef.current = true;
    setExportBusy(true);
    setExportProgress("正在读取完整聊天记录…");
    setExportError(null);
    setExportWarning(null);
    try {
      const chatId = conversation?.id ?? active;
      let fullMessages = await exportChatHistory(chatId);
      if (fullMessages.length === 0 && messages.length > 0) {
        // 刚发出/尚未落库的消息可能不在服务端快照里：退回当前已加载消息，避免导出空文件。
        fullMessages = messages;
      }
      setExportProgress("正在整理聊天记录…");
      const result = await buildExportArtifacts({
        conversation,
        messages: fullMessages,
        formats,
        loadMedia: readMediaBytes,
        now: Date.now(),
        onProgress: (progress) => setExportProgress(progress.label),
      });

      const saved: ExportFormat[] = [];
      const canceled: ExportFormat[] = [];
      const saveErrors: string[] = [];
      for (const artifact of result.artifacts) {
        try {
          const ok = await saveExportArtifact(artifact);
          if (ok) saved.push(artifact.format);
          else canceled.push(artifact.format);
        } catch (cause) {
          saveErrors.push("保存 " + exportFormatLabel(artifact.format) + " 失败：" + (cause instanceof Error ? cause.message : String(cause)));
        }
      }
      const errors = [...result.errors.map((item) => item.message), ...saveErrors];
      if (errors.length) setExportError(errors.join("\n"));
      if (result.warnings.length) {
        setExportWarning("以下资源加载失败，已在导出内容中用占位替代：\n" + result.warnings.join("\n"));
      }

      const warnText = result.warnings.length ? "（" + result.warnings.length + " 个资源加载失败，已用占位）" : "";
      if (saved.length === 0) {
        if (errors.length) {
          showToast("导出失败");
          return;
        }
        if (canceled.length) {
          setExportOpen(false);
          showToast("已取消");
          return;
        }
        setExportError("没有可保存的导出文件，请检查聊天记录后重试");
        showToast("没有可保存的导出文件");
        return;
      }
      if (errors.length) {
        showToast("已保存 " + saved.map(exportFormatLabel).join("、") + "；其余导出失败" + warnText);
        return;
      }
      if (result.warnings.length) {
        // 有资源失败时保留弹窗展示可定位的 warning；文件本身已成功保存。
        showToast("已导出 " + saved.map(exportFormatLabel).join("、") + warnText);
        return;
      }
      setExportOpen(false);
      const canceledText = canceled.length ? "；已取消 " + canceled.map(exportFormatLabel).join("、") : "";
      showToast("已导出 " + saved.map(exportFormatLabel).join("、") + canceledText);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setExportError(message || "导出失败");
      showToast(message || "导出失败");
    } finally {
      exportRunningRef.current = false;
      setExportBusy(false);
      setExportProgress("");
    }
  };

  const deleteMessage = async (id: string) => {
    try {
      await api.deleteMessage(id);
      setMessages((current) => current.filter((item) => item.id !== id));
      dropTranslations([id]);
      api.state().then(applySnapshot).catch(() => undefined);
      showUndoBar([id], "已删除这条消息");
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "删除失败");
    }
  };

;

  if (error) {
    return (
      <div className="empty" style={{ height: "100vh" }}>
        <div>连不上本机的主机服务</div>
        <div style={{ fontSize: 12, opacity: 0.7 }}>{error}</div>
        <button className="btn" onClick={() => location.reload()}>重试</button>
      </div>
    );
  }

  if (!ready) {
    return <div className="empty" style={{ height: "100vh" }}>正在启动鲸聊…</div>;
  }

  const isAI = conversation?.kind === "ai";
  const subtitle = isAI
    ? conversation?.role || "AI 会话"
    : health?.phoneOnline
      ? (health.peer ?? "手机") + " · 已连接"
      : "手机未连接";
  const relationship = relationshipLabel(conversation);
  /** 非中文 AI 对话：才显示语言/翻译标记与右键翻译 */
  const foreignAI = isForeignAIConversation(conversation);
  const autoTranslate = autoTranslateOn(conversation);
  const menuCanTranslate = msgMenu ? canTranslateMessage(conversation, msgMenu.message) : false;
  const menuTranslation = msgMenu ? translations[msgMenu.message.id] : undefined;
  const headerAvatarUrl = conversationAvatarUrl(conversation, avatars, peerUserId) ?? "";

  const unreadTotal = Object.values(unreadByChat).reduce((sum, value) => sum + value, 0);

  return (
    <div className="app-root">
      <Shell
        title="鲸聊"
        subtitle={health?.pluginOnline ? "大肥鱼[AI]" : undefined}
        tab={tab}
        onChange={(next) => {
          setTab(next);
          if (next === "contacts" && !contactId) setContactId(active);
        }}
        health={health}
        unread={unreadTotal}
        version={version}
        onAvatar={() => setTab("profile")}
        onPair={() => setDialog("pair")}
        onSettings={() => setTab("settings")}
        list={
          tab === "chat" ? (
            <ConversationList
              conversations={conversations}
              active={active}
              unreadByChat={unreadByChat}
              latest={latest}
              query={searchQuery}
              onQuery={setSearchQuery}
              onSelect={(id: string) => void selectChat(id)}
              onNew={() => setDialog("new")}
              pinned={pinned}
              onContextMenu={(event, id) => {
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY, chatId: id });
              }}
              avatars={avatars}
              peerUserId={peerUserId}
            />
          ) : tab === "contacts" ? (
            <ContactList
              conversations={conversations}
              selected={contactId}
              onSelect={setContactId}
              avatars={avatars}
              peerUserId={peerUserId}
              onOpenChat={(id: string) => {
                setTab("chat");
                void selectChat(id);
              }}
            />
          ) : tab === "moments" ? (
            <MomentList
              onOpenPage={(page) => setSpacePage(page)}
              selected={momentId}
              onSelect={setMomentId}
              refreshKey={refreshKey}
            />
          ) : tab === "calendar" ? (
            <CalendarSide
              selectedDate={calendarDate}
              onSelectDate={setCalendarDate}
              refreshKey={refreshKey}
              onToast={showToast}
              onEdit={(item: CalendarItem) => setEditor({ mode: "edit", item })}
              onChanged={() => bumpRefresh(0)}
            />
          ) : (
            <MeEntries
              avatarUrl={avatarUrlOf("pc", avatars)}
              nickname={nickname}
              signature={signature}
              onHelp={() => showToast("有问题就在聊天里说")}
              onSettings={() => setTab("settings")}
              onProfile={() => setTab("profile")}
            />
          )
        }
      >
        {tab === "chat" && (
          <div className="chat-surface">
            <ChatBackground doc={deco.self?.chat_background ?? null} />
            <header className="chat-header">
              {/* key 跟 URL 走：AvatarPhoto 在 url 从空变有、又命中缓存时不会重置 broken 状态，换 key 强制重挂载 */}
              <AvatarPhoto
                key={headerAvatarUrl || "chat-header-fallback"}
                url={headerAvatarUrl}
                className="avatar avatar-photo"
                style={{ width: 40, height: 40 }}
                fallback={
                  <div className={"avatar" + (isAI ? " ai" : "")}>{isAI ? <WhaleLogo size={20} /> : <ChatIcon size={18} />}</div>
                }
              />
              <div className="chat-head-main">
                <div className="chat-title">
                  <span className="chat-title-name">{conversation?.title ?? "聊天"}</span>
                  {relationship ? (
                    <span className="rel-tag" title={"关系：" + relationship}>
                      {relationship}
                    </span>
                  ) : null}
                  {isAI && <span className="conv-tag">AI</span>}
                  {isAI && (
                    <DeepSeekStatusBadge
                      status={deepSeekStatus}
                      refreshing={deepSeekRefreshing}
                      onRefresh={() => void refreshDeepSeekStatus()}
                    />
                  )}
                </div>
                <div className="chat-sub">
                  <span>{subtitle}</span>
                  {foreignAI && (
                    <span
                      className="pill lang"
                      title={
                        "对方使用语言：" +
                        languageName(activeLanguage) +
                        (autoTranslate ? "；新消息自动翻译" : "；已关闭自动翻译（可右键手动翻译）")
                      }
                    >
                      {languageName(activeLanguage)} · {autoTranslate ? "自动翻译" : "手动翻译"}
                    </span>
                  )}
                  {isAI && (
                    <span
                      className={
                        "pill" + (dshPlugin && (!dshPlugin.installed || dshPlugin.updateAvailable) ? " warn" : health?.pluginOnline ? " ok" : " warn")
                      }
                    >
                      {dshPlugin && !dshPlugin.installed
                        ? "未安装插件"
                        : dshPlugin?.updateAvailable
                          ? "插件需更新"
                          : pluginNeedsRestart
                            ? "插件待重启"
                            : health?.pluginOnline
                              ? "插件在线"
                              : dshPlugin?.enabled
                                ? "插件离线"
                                : "缺 DSH 插件"}
                    </span>
                  )}
                  {!isAI && !health?.phoneOnline && <span className="pill warn">离线</span>}
                </div>
              </div>
              <div className="header-actions">
                {!isAI && (
                  <>
                  </>
                )}
                {isAI && conversation && (
                  <button
                    className="icon-btn"
                    title="删除这个会话"
                    onClick={async () => {
                      const okay = await askConfirm(
                        "删除对话「" + conversation.title + "」？里面的聊天记录会一起删掉，删了找不回来。",
                        "删除",
                      );
                      if (!okay) return;
                      try {
                        await api.deleteConversation(conversation.id);
                        await selectChat("chat");
                        showToast("会话已删除");
                      } catch (error) {
                        showToast(error instanceof Error ? error.message : "删除失败");
                      }
                    }}
                  >
                    <TrashIcon size={16} />
                  </button>
                )}
                <button
                  className={"icon-btn" + (selecting ? " active" : "")}
                  title={selecting ? "退出多选" : "多选删除消息"}
                  onClick={() => {
                    setSelecting((current) => !current);
                    setSelectedIds(new Set());
                  }}
                >
                  <CheckAllIcon size={17} />
                </button>
                <button
                  className="icon-btn"
                  title="导出聊天记录"
                  onClick={() => {
                    setExportError(null);
                    setExportWarning(null);
                    setExportProgress("");
                    setExportOpen(true);
                  }}
                >
                  <DownloadIcon size={17} />
                </button>
                <button className="icon-btn" title="配对手机" onClick={() => setDialog("pair")}><QrIcon size={17} /></button>
                {conversation && (
                  <button
                    className="icon-btn"
                    title={isAI ? "本对话设置（人格 / 关系 / 语言 / 头像 / 拟人 / 音色）" : "聊天设置"}
                    onClick={() => {
                      if (isAI) setPersonaFor(conversation.id);
                      else setChatSettingsFor(conversation.id);
                    }}
                  >
                    <SettingsIcon size={17} />
                  </button>
                )}
              </div>
            </header>

            {conversation?.kind === "ai" && dshPlugin && (!dshPlugin.installed || dshPlugin.updateAvailable) && (
              <div className="plugin-banner">
                <span className="plugin-banner-text">
                  {dshPlugin.installed ? "要更新插件（DeepSeek Harness）" : "要安装插件（DeepSeek Harness）"}
                </span>
                <button
                  className="plugin-banner-btn"
                  disabled={pluginInstalling}
                  onClick={async () => {
                    setPluginInstalling(true);
                    const wasInstalled = dshPlugin.installed;
                    try {
                      const installed = await window.whale?.dshPlugin("install");
                      if (!installed?.ok) {
                        showToast("插件更新失败：" + (installed?.reason ?? ""));
                        return;
                      }
                      const result = await window.whale?.dshPlugin("status");
                      if (result?.status) setDshPlugin(result.status);
                      setPluginNeedsRestart(true);
                      showToast(wasInstalled ? "插件已更新，重启 DSH Desktop 后生效" : "插件已安装，重启 DSH Desktop 后生效");
                    } catch (error) {
                      showToast("插件安装失败：" + (error instanceof Error ? error.message : String(error)));
                    } finally {
                      setPluginInstalling(false);
                    }
                  }}
                >
                  {pluginInstalling
                    ? dshPlugin.installed ? "更新中…" : "安装中…"
                    : dshPlugin.installed ? "更新" : "安装"}
                </button>
              </div>
            )}
            {conversation?.kind === "ai" && pluginNeedsRestart && (
              <div className="plugin-banner">
                <span className="plugin-banner-text">DSH 插件已更新，重启 DSH Desktop 后自动说说 / Markdown 等新功能生效</span>
                <button className="plugin-banner-btn" onClick={() => setPluginNeedsRestart(false)}>
                  知道了
                </button>
              </div>
            )}
            {isAI && (
              <DeepSeekStatusBanner
                status={deepSeekStatus}
                refreshing={deepSeekRefreshing}
                onRefresh={() => void refreshDeepSeekStatus()}
              />
            )}
            <MessageList
              focusId={focusId}
              onFocusDone={() => setFocusId(null)}
              onEdit={(item) => {
                setEditTarget(item);
                setEditDraft(item.payload?.text ?? "");
              }}
              onMenu={(item, at) => setMsgMenu({ message: item, x: at.x, y: at.y })}
              selecting={selecting}
              selected={selectedIds}
              onSelectStart={(id) => {
                setSelecting(true);
                setSelectedIds(new Set([id]));
                lastPickedRef.current = id;
              }}
              onToggleSelect={(id, shift) =>
                setSelectedIds((current) => {
                  const next = new Set(current);
                  const anchor = lastPickedRef.current;
                  if (shift && anchor && anchor !== id) {
                    const from = messages.findIndex((item) => item.id === anchor);
                    const to = messages.findIndex((item) => item.id === id);
                    if (from >= 0 && to >= 0) {
                      const start = Math.min(from, to);
                      const end = Math.max(from, to);
                      for (let index = start; index <= end; index += 1) next.add(messages[index].id);
                      return next;
                    }
                  }
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  lastPickedRef.current = id;
                  return next;
                })
              }
            onReply={(item) => setReplyTo({ id: item.id, who: item.sender === "pc" ? "我" : item.sender === "dsh" ? "大肥鱼" : "手机", text: item.payload?.text ?? "[非文本]" })}
              chatId={active}
              deco={deco}
              avatars={avatars}
              conversation={conversation}
              translations={translations}
              onTranslate={(item, force) => void translateMessage(item, force)}
              dark={resolvedTheme === "dark"}
              flyId={flyTarget?.id ?? null}
              flyFrom={flyTarget?.from ?? null}
              messages={messages}
              typing={typing}
              failed={failedSends.filter((item) => item.chatId === active)}
              onDelete={(id) => void deleteMessage(id)}
              onRetry={async (item) => {
                try {
                  await api.send(item.text, item.chatId);
                  setFailedSends((current) => current.filter((row) => row.id !== item.id));
                } catch (error) {
                  showToast(error instanceof Error ? error.message : "还是没发出去");
                }
              }}
            />

            {!selecting && recentDelete && (
              <div className="select-bar undo-bar">
                <span className="select-count">{recentDelete.text}</span>
                <button
                  className="btn"
                  onClick={() => {
                    const ids = recentDelete.ids;
                    setRecentDelete(null);
                    void api
                      .undoDelete(ids)
                      .then(async (restored) => {
                        await loadChat(activeRef.current);
                        api.state().then(applySnapshot).catch(() => undefined);
                        showToast(restored.restored > 0 ? "已撤销，消息回来了" : "撤销失败：太晚了");
                      })
                      .catch((error) => showToast(error instanceof Error ? error.message : "撤销失败"));
                  }}
                >
                  撤销
                </button>
                <button className="btn" onClick={() => setRecentDelete(null)}>
                  关闭
                </button>
              </div>
            )}
            {selecting && (
              <div className="select-bar">
                <span className="select-count">
                  已选 {selectedIds.size} 条 · Shift 点选连选一段，Esc 退出
                </span>
                <button
                  className="btn"
                  onClick={() =>
                    setSelectedIds(new Set(messages.map((item) => item.id)))
                  }
                >
                  全选
                </button>
                <button className="btn" onClick={() => setSelectedIds(new Set())}>清空</button>
                <button className="btn danger" disabled={selectedIds.size === 0} onClick={() => void batchDelete()}>
                  删除
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    setSelecting(false);
                    setSelectedIds(new Set());
                  }}
                >
                  取消
                </button>
              </div>
            )}
            <TaskBar tasks={tasks.filter((task) => task.chatId === active)} />
            <Composer
              chatId={active}
              stickerVersion={stickerVersion}
              onStickersChanged={handleStickersChanged}
              replyTo={replyTo}
              onCancelReply={() => setReplyTo(null)}
              onSent={(from) => {
                if (reducedMotion || !from) return;
                pendingFly.current = from;
              }}
              onToast={showToast}
              onSendFailed={(text) =>
                setFailedSends((current) => [
                  ...current,
                  { id: "f_" + Math.random().toString(36).slice(2), chatId: active, text },
                ])
              }
            />
          </div>
        )}

        {tab === "contacts" && (
          <div className="profile-pane">
            {(() => {
              const target = conversations.find((item) => item.id === contactId);
              if (!target) return <div className="empty-hint">从左侧选择一位联系人</div>;
              const whaleId = "whale_" + target.id.replace(/[^a-z0-9]/gi, "").slice(0, 6);
              const targetRelationship = relationshipLabel(target);
              const targetForeignAI = isForeignAIConversation(target);
              const targetAvatarUrl = avatarFor(target) ?? "";
              return (
                <>
                  <div className="profile-head">
                    <AvatarPhoto
                      key={targetAvatarUrl || "contact-fallback"}
                      url={targetAvatarUrl}
                      className="avatar big avatar-photo"
                      fallback={
                        <div className={"avatar big" + (target.kind === "ai" ? " ai" : "")}>
                          {target.kind === "ai" ? <WhaleLogo size={26} /> : <ChatIcon size={24} />}
                        </div>
                      }
                    />
                    <div>
                      <div className="profile-name">
                        <span className="profile-name-text">{target.title}</span>
                        {targetRelationship ? (
                          <span className="rel-tag" title={"关系：" + targetRelationship}>
                            {targetRelationship}
                          </span>
                        ) : null}
                        {target.kind === "ai" && <span className="conv-tag">AI</span>}
                      </div>
                      <div className="profile-sub">鲸聊号：{whaleId}</div>
                      <div className="profile-sub">{target.role || "这个局域网里的联系人"}</div>
                    </div>
                  </div>
                  <div className="profile-actions">
                    <button
                      className="btn primary"
                      onClick={() => {
                        setTab("chat");
                        void selectChat(target.id);
                      }}
                    >
                      发消息
                    </button>
                  </div>
                  <div className="profile-rows">
                    <div><span>备注名</span><strong>{target.title}</strong></div>
                    <div><span>来源</span><strong>局域网直连</strong></div>
                    <div><span>类型</span><strong>{target.kind === "ai" ? "AI 会话" : "本机"}</strong></div>
                    {targetForeignAI && (
                      <div>
                        <span>对方语言</span>
                        <strong>
                          {languageName(conversationLanguage(target))} · {autoTranslateOn(target) ? "自动翻译" : "手动翻译"}
                        </strong>
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {tab === "calendar" && (
          <CalendarPage
            date={calendarDate}
            refreshKey={refreshKey}
            onToast={showToast}
            onNew={(kind: CalendarKind) => setEditor({ mode: "create", kind, date: calendarDate })}
            onEdit={(item: CalendarItem) => setEditor({ mode: "edit", item })}
            onChanged={() => bumpRefresh(0)}
          />
        )}

        {tab === "moments" && (
          spacePage ? (
            <div className="space-page">
              <div className="space-page-head">
                <button className="icon-btn" title="返回" onClick={() => setSpacePage(null)}><ChevronLeft size={16} /></button>
                <span>
                  {spacePage === "moments" ? "说说" : spacePage === "album" ? "相册" : spacePage === "guestbook" ? "留言" : "信息"}
                </span>
              </div>
              <div className="space-page-body">
                {spacePage === "notify" ? (
                  <NotifyPanel refreshKey={refreshKey} />
                ) : (
                  <SpaceView
                    prefs={prefs}
                    onPrefs={setPrefs}
                    onToast={showToast}
                    onClose={() => setSpacePage(null)}
                    initialTab={spacePage}
                    chrome={false}
                  />
                )}
              </div>
            </div>
          ) : momentId ? (
            <div className="profile-pane">
              <MomentDetail momentId={momentId} onChanged={() => setRefreshKey((value) => value + 1)} />
            </div>
          ) : (
            <SpaceHome
              onToast={showToast}
              onOpenSettings={() => setTab("settings")}
              prefs={prefs as Record<string, unknown>}
              onPrefs={(next) => setPrefs(next as typeof prefs)}
              refreshKey={refreshKey}
            />
          )
        )}

        {tab === "profile" && (
          <div className="profile-pane">
            <div className="profile-hero">
              <div className="avatar huge ai"><WhaleLogo size={44} /></div>
              <div className="profile-hero-main">
                <div className="profile-name big">{nickname || "我"}</div>
                <div className="profile-sub">鲸聊号：whale_local</div>
                <div className="profile-sub">{signature || "还没有签名"}</div>
              </div>
              {myQr && (
                <div className="me-qr">
                  <img src={myQr} alt="我的二维码" />
                  <div className="profile-sub" style={{ textAlign: "center" }}>扫我加好友</div>
                </div>
              )}
            </div>

            {profileEditing ? (
              <div className="profile-edit">
                <div className="field">
                  <label>昵称</label>
                  <input value={nickname} onChange={(event) => setNickname(event.target.value)} placeholder="起个名字" />
                </div>
                <div className="field">
                  <label>个性签名</label>
                  <input value={signature} onChange={(event) => setSignature(event.target.value)} placeholder="说一句" />
                </div>
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <button
                    className="btn primary"
                    onClick={() => {
                      localStorage.setItem("whale.nickname", nickname);
                      localStorage.setItem("whale.signature", signature);
                      setProfileEditing(false);
                      showToast("已保存");
                    }}
                  >
                    保存
                  </button>
                  <button className="btn" onClick={() => setProfileEditing(false)}>取消</button>
                </div>
              </div>
            ) : (
              <div className="profile-actions">
                <button className="btn primary" onClick={() => setProfileEditing(true)}>编辑资料</button>
                <button className="btn" onClick={() => setDialog("pair")}>配对手机</button>
                <button className="btn" onClick={() => setTab("settings")}>设置</button>
              </div>
            )}

            <div className="profile-rows">
              <div><span>设备</span><strong>{String(prefs.deviceName ?? "这台电脑")}</strong></div>
              <div><span>手机</span><strong>{health?.phoneOnline ? "已连接" : "未连接"}</strong></div>
            </div>
          </div>
        )}

        {tab === "settings" && (
          <SettingsDialog
            inline
            initialTab={shotTab}
            health={health}
            prefs={prefs}
            onClose={() => setTab("chat")}
            onPrefs={setPrefs}
            onToast={showToast}
            onEditPersona={() => setPersonaOpen(true)}
            onStickersChanged={handleStickersChanged}
            pluginNeedsRestart={pluginNeedsRestart}
          />
        )}

        {tab === "me" && (
          <div className="profile-pane">
            <div className="settings-title">设置</div>
            <div className="settings-group">
              <div className="settings-group-title">通用</div>
              <div className="settings-row" onClick={() => setTab("settings")}>
                <span>外观与主题</span><em>›</em>
              </div>
              <div className="settings-row" onClick={() => setTab("settings")}>
                <span>开机自启 / 托盘</span><em>›</em>
              </div>
              <div className="settings-row" onClick={() => setTab("settings")}>
                <span>通知与免打扰</span><em>›</em>
              </div>
            </div>
            <div className="settings-group">
              <div className="settings-group-title">账号</div>
              <div className="settings-row" onClick={() => setTab("profile")}>
                <span>我的资料</span><em>›</em>
              </div>
              <div className="settings-row" onClick={() => setDialog("pair")}>
                <span>配对手机</span><em>›</em>
              </div>
              <div className="settings-row" onClick={() => setTab("settings")}>
                <span>解除配对</span><em>›</em>
              </div>
            </div>
          </div>
        )}
      </Shell>

      {menu && (
        <>
          <div className="menu-backdrop" onClick={() => setMenu(null)} onContextMenu={(event) => event.preventDefault()} />
          <div className="context-menu" style={{ left: menu.x, top: menu.y }}>
            <button
              onClick={() => {
                togglePin(menu.chatId);
                setMenu(null);
              }}
            >
              {pinned.includes(menu.chatId) ? "取消置顶" : "置顶会话"}
            </button>
            <button
              onClick={() => {
                toggleMute(menu.chatId);
                setMenu(null);
              }}
            >
              {muted.includes(menu.chatId) ? "取消免打扰" : "消息免打扰"}
            </button>
            <button
              onClick={() => {
                setUnreadByChat((current) => ({ ...current, [menu.chatId]: (current[menu.chatId] ?? 0) + 1 }));
                setMenu(null);
              }}
            >
              标记未读
            </button>
            {menu.chatId.startsWith("ai:") && (
              <button
                className="danger"
                onClick={async () => {
                  const id = menu.chatId;
                  const target = conversations.find((item) => item.id === id);
                  setMenu(null);
                  const okay = await askConfirm(
                    "删除对话「" + (target?.title ?? id) + "」？里面的聊天记录会一起删掉，删了找不回来。",
                    "删除",
                  );
                  if (!okay) return;
                  try {
                    await api.deleteConversation(id);
                    if (active === id) await selectChat("chat");
                    showToast("会话已删除");
                  } catch (error) {
                    showToast(error instanceof Error ? error.message : "删除失败");
                  }
                }}
              >
                删除会话
              </button>
            )}
          </div>
        </>
      )}

      {dialog === "pair" && (
        <PairingDialog
          health={health}
          onToast={showToast}
          onClose={() => setDialog(null)}
          onPaired={() => {
            setDialog(null);
            showToast("配对成功");
            api.state().then(applySnapshot).catch(() => undefined);
          }}
        />
      )}

      {dialog === "settings" && (
        <SettingsDialog
          health={health}
          prefs={prefs}
          onClose={() => setDialog(null)}
          onPrefs={setPrefs}
          onToast={showToast}
          onEditPersona={() => setPersonaOpen(true)}
          pluginNeedsRestart={pluginNeedsRestart}
        />
      )}

      {dialog === "new" && (
        <NewAIConversationDialog
          onClose={() => setDialog(null)}
          onCreated={async (next) => {
            // 先关弹窗并把新会话并入列表（SSE 广播可能还没到），再切过去加载聊天记录
            setDialog(null);
            setConversations((current) =>
              current.some((item) => item.id === next.id) ? current : [...current, next],
            );
            await selectChat(next.id);
          }}
          onToast={showToast}
        />
      )}

      {searchResults !== null && (
        <div className="backdrop" onClick={() => setSearchQuery("")}>
          <div className="dialog wide" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <SearchIcon size={16} />
              <div className="dialog-title">搜索「{searchQuery}」</div>
              <button className="icon-btn" style={{ marginLeft: "auto" }} onClick={() => setSearchQuery("")}>
                <CloseIcon size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <div className="search-results">
                {searchResults.length === 0 && <div className="hint">没找到</div>}
                {searchResults.map((message) => (
                  <button
                    key={message.id}
                    className="search-item"
                    onClick={async () => {
                      setSearchQuery("");
                      // 先切会话把消息载进来，再定位，不然列表里还找不到这条
                      if (message.chatId !== activeRef.current) await selectChat(message.chatId);
                      setFocusId(message.id);
                    }}
                  >
                    <div className="who">{message.sender === "mobile" ? "手机" : message.sender === "dsh" ? "AI" : "电脑"}</div>
                    <div>{highlight(previewText(message), searchQuery)}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {exportOpen && (
        <ExportDialog
          conversation={conversation}
          loadedCount={messages.length}
          busy={exportBusy}
          progress={exportProgress}
          error={exportError}
          warning={exportWarning}
          onClose={() => {
            if (!exportBusy) setExportOpen(false);
          }}
          onExport={(formats) => {
            void handleExport(formats);
          }}
        />
      )}

      {msgMenu && (
        <>
          <div
            className="menu-backdrop"
            onClick={() => setMsgMenu(null)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMsgMenu(null);
            }}
          />
          <div
            className="context-menu"
            style={{ position: "fixed", left: msgMenu.x, top: msgMenu.y, zIndex: 200 }}
          >
            <button
              onClick={() => {
                setReplyTo({
                  id: msgMenu.message.id,
                  who: msgMenu.message.sender === "pc" ? "我" : msgMenu.message.sender === "dsh" ? "大肥鱼" : "手机",
                  text: msgMenu.message.payload?.text ?? "[非文本]",
                });
                setMsgMenu(null);
              }}
            >
              引用回复
            </button>
            {menuCanTranslate && (
              <button
                disabled={menuTranslation?.status === "pending"}
                onClick={() => {
                  const target = msgMenu.message;
                  const force = menuTranslation?.status === "ready" || menuTranslation?.status === "error";
                  setMsgMenu(null);
                  void translateMessage(target, force);
                }}
              >
                {menuTranslation?.status === "pending"
                  ? "翻译中…"
                  : menuTranslation?.status === "ready" || menuTranslation?.status === "error"
                    ? "重新翻译"
                    : "翻译"}
              </button>
            )}
            {msgMenu.message.sender === "pc" && (msgMenu.message.payload?.text ?? "") !== "" && (
              <button
                onClick={() => {
                  setEditTarget(msgMenu.message);
                  setEditDraft(msgMenu.message.payload?.text ?? "");
                  setMsgMenu(null);
                }}
              >
                编辑
              </button>
            )}
            {(msgMenu.message.payload?.text ?? "") !== "" && (
              <button
                onClick={() => {
                  const text = msgMenu.message.payload?.text ?? "";
                  void navigator.clipboard?.writeText(text);
                  setMsgMenu(null);
                  showToast("已复制");
                }}
              >
                复制文字
              </button>
            )}
            <button
              className="danger"
              onClick={() => {
                const id = msgMenu.message.id;
                setMsgMenu(null);
                void deleteMessage(id);
              }}
            >
              删除
            </button>
          </div>
        </>
      )}

      {editTarget && (
        <div className="backdrop" onClick={() => setEditTarget(null)}>
          <div className="dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <div className="dialog-title">编辑消息</div>
            </div>
            <div className="dialog-body">
              <textarea
                value={editDraft}
                autoFocus
                onChange={(event) => setEditDraft(event.target.value)}
                rows={4}
                style={{ width: "100%", resize: "vertical" }}
              />
            </div>
            <div className="dialog-foot">
              <button className="btn" onClick={() => setEditTarget(null)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={async () => {
                  const body = editDraft.trim();
                  if (!body) {
                    showToast("不能改成空的");
                    return;
                  }
                  try {
                    const result = await api.editMessage(editTarget.id, body);
                    setMessages((current) => current.map((item) => (item.id === result.message.id ? result.message : item)));
                    // 编辑后旧译文作废（主机清缓存并发 removed；若开着自动翻译会按新文本重新排队）
                    if (result.message.chatId === activeRef.current) {
                      void loadTranslations(result.message.chatId);
                    }
                    setEditTarget(null);
                    showToast("已修改");
                  } catch (error) {
                    showToast(error instanceof Error ? error.message : "改不动");
                  }
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {personaOpen && <PersonaDialog onClose={() => setPersonaOpen(false)} onToast={showToast} />}

      {personaFor && (
        <ConversationDialog
          conversation={conversations.find((item) => item.id === personaFor) ?? {
            id: personaFor,
            title: "AI 会话",
            kind: "ai",
            role: "",
            updatedAt: 0,
          }}
          onClose={() => setPersonaFor(null)}
          onSaved={(next) =>
            setConversations((current) => current.map((item) => (item.id === next.id ? next : item)))
          }
          onToast={showToast}
          onEditGlobal={() => setPersonaOpen(true)}
        />
      )}
      {chatSettingsFor && (() => {
        const target = conversations.find((item) => item.id === chatSettingsFor);
        if (!target) return null;
        return (
          <ChatSettingsDialog
            conversation={target}
            health={health}
            pinned={pinned.includes(target.id)}
            muted={muted.includes(target.id)}
            onClose={() => setChatSettingsFor(null)}
            onSaved={(next) => {
              setConversations((current) =>
                current.map((item) => (item.id === target.id ? { ...item, title: next.title } : item)),
              );
              if (next.pinned !== pinned.includes(target.id)) togglePin(target.id);
              if (next.muted !== muted.includes(target.id)) toggleMute(target.id);
              showToast("聊天设置已保存");
            }}
            onToast={showToast}
          />
        );
      })()}
      {pairing && !dialog && health?.phoneOnline ? null : null}

      {/* 新建/编辑日程·任务·提醒（全局，左栏待办/接下来与主区都能打开） */}
      {editor && (
        <CalendarItemDialog
          state={editor}
          onClose={() => setEditor(null)}
          onToast={showToast}
          onSaved={(message) => {
            setEditor(null);
            bumpRefresh(0);
            showToast(message);
          }}
        />
      )}

      {/* 到点/错过的提醒弹窗（全局，跨 tab 覆盖在最上层） */}
      <ReminderHost
        batches={dueBatches}
        enabled={prefs.calendarPopup !== false}
        onDismissBatch={dismissDueBatch}
        onRemoveItems={removeDueItems}
        onToast={showToast}
        onChanged={() => bumpRefresh(0)}
      />

      <ConfirmHost />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
