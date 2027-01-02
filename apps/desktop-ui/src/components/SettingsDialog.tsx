import { useEffect, useState, useCallback } from "react";
import { api, getApiBase, mediaUrl , fetchWithToken } from "../api";
import { askConfirm } from "../confirm";
import type { Health, HolidayInfo, Prefs } from "../types";
import { normalizeThemeMode } from "../theme";
import {
  CalendarIcon,
  LaptopIcon,
  SettingsAi,
  SettingsAppearance,
  SettingsDecor,
  SettingsIcon,
  SettingsNotify,
  SettingsSticker,
  SettingsSync,
  WhaleLogo,
} from "../Icons";
import { mediaUrlOf, type DecoCatalog, type DecoSelection } from "../deco/model";
import { cropSquareJpeg } from "../deco/avatar";
import BackupPanel from "./BackupPanel";


/** 只填数字：失焦或回车才夹到阈值内，旁边把范围标出来。 */
function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  unit = "",
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  format?: (value: number) => string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const clamp = (raw: number) => {
    if (!Number.isFinite(raw)) return min;
    const snapped = Math.round(raw / step) * step;
    return Math.min(max, Math.max(min, Number(snapped.toFixed(4))));
  };
  const commit = () => {
    const next = clamp(Number(draft));
    setDraft(String(next));
    if (next !== value) onChange(next);
  };
  const text = (input: number) => (format ? format(input) : input + unit);

  return (
    <div className="field number-field">
      <label>{label}</label>
      <div className="number-row">
        <input
          className="number-input"
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              commit();
              event.currentTarget.blur();
            }
          }}
        />
        {unit ? <span className="number-unit">{unit}</span> : null}
        <span className="number-range">
          {text(min)} ~ {text(max)}
        </span>
      </div>
    </div>
  );
}

type Tab = "look" | "deco" | "sticker" | "ai" | "notify" | "calendar" | "conn";

const TABS: { id: Tab; label: string; Icon: (props: { size?: number }) => JSX.Element }[] = [
  { id: "look", label: "外观", Icon: SettingsAppearance },
  { id: "deco", label: "装扮", Icon: SettingsDecor },
  { id: "sticker", label: "表情包", Icon: SettingsSticker },
  { id: "ai", label: "AI", Icon: SettingsAi },
  { id: "notify", label: "通知", Icon: SettingsNotify },
  { id: "calendar", label: "日历", Icon: CalendarIcon },
  { id: "conn", label: "连接与更新", Icon: SettingsSync },
];

/** 把媒体存到本地（头像/背景可下载）。 */
async function downloadMedia(mediaId: string, name: string) {
  const response = await fetch(mediaUrl(mediaId));
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 上传自定义装饰：选图 → 传媒体 → 登记成 catalog 里的条目。 */
function useDecoUpload(reload: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const upload = useCallback(
    async (kind: "bubble" | "frame" | "background" | "pendant") => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/webp,image/jpeg";
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        setBusy(kind);
        try {
          const api = getApiBase();
          const response = await fetch(api + "/upload?name=" + encodeURIComponent(file.name) + "&mime=" + encodeURIComponent(file.type || "image/png"), {
            method: "POST",
            body: await file.arrayBuffer(),
          });
          if (!response.ok) throw new Error(await response.text());
          const media = (await response.json()) as { id: string };
          const meta =
            kind === "frame"
              ? { outerRatio: 1.35, innerSafeRatio: 0.8, maskShape: "circle" }
              : kind === "bubble"
                ? { slice: 42, borderWidthDp: 14, textColor: "#1B2430" }
                : kind === "pendant"
                  ? { sizeDp: 24, offsetX: -8, offsetY: -10 }
                  : {};
          const created = await fetch(api + "/deco/custom", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind, name: file.name.replace(/\.[^.]+$/, "").slice(0, 16), mediaId: media.id, meta }),
          });
          if (!created.ok) throw new Error(await created.text());
          reload();
        } catch (error) {
          window.alert("上传失败：" + (error instanceof Error ? error.message : String(error)));
        } finally {
          setBusy(null);
        }
      };
      input.click();
    },
    [reload],
  );
  return { busy, upload };
}

/** 节假日数据状态文案：updatedAt=0 表示还没联网成功更新过（正在用内置/缓存数据）。 */
function holidayUpdatedText(updatedAt: number): string {
  if (!updatedAt || !Number.isFinite(updatedAt)) return "尚未联网更新（使用内置/缓存数据）";
  try {
    return new Date(updatedAt).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return new Date(updatedAt).toLocaleString();
  }
}

function holidayYears(years: number[] | undefined): number[] {
  return [...new Set((years ?? []).filter((year) => Number.isFinite(year)))].sort((a, b) => a - b);
}

function holidaySources(sources: string[] | undefined): string[] {
  return [...new Set((sources ?? []).map((source) => String(source ?? "").trim()).filter(Boolean))];
}

export default function SettingsDialog({
  health,
  prefs,
  onClose,
  initialTab,
  onEditPersona,
  onPrefs,
  onToast,
  onStickersChanged,
  pluginNeedsRestart = false,
  inline = false,
}: {
  health: Health | null;
  prefs: Prefs;
  onClose: () => void;
  onEditPersona?: () => void;
  onPrefs: (prefs: Prefs) => void;
  onToast: (text: string) => void;
  /** 表情包加删后通知外面：输入框面板和消息渲染都跟着刷新 */
  onStickersChanged?: () => void;
  /** 桌面端已把新版插件文件同步进 DSH profile，等待重启 DSH Desktop */
  pluginNeedsRestart?: boolean;
  /** 作为整页使用时不套弹窗外壳 */
  inline?: boolean;
  initialTab?: Tab;
}) {
  const ai = (prefs.ai ?? {}) as { maxBubbles?: number; bubbleDelayMs?: number; showReasoning?: boolean };
  const quiet = (prefs.quiet ?? {}) as { from?: string; to?: string };

  const [tab, setTab] = useState<Tab>(initialTab ?? "look");
  useEffect(() => {
    api
      .devices()
      .then((result) => setDevices(result.devices))
      .catch(() => undefined);
  }, []);
  const [deviceName, setDeviceName] = useState(String(prefs.deviceName ?? "这台电脑"));
 const [theme, setTheme] = useState<"system" | "dark" | "light">(normalizeThemeMode(prefs.themeMode));
  const [accent, setAccent] = useState(String(prefs.accent ?? "#fb7299"));
  const [radius, setRadius] = useState(Number(prefs.bubbleRadius ?? 18));
  const [fontSize, setFontSize] = useState(Number(prefs.fontSize ?? 14.5));
  const [imageMaxWidth, setImageMaxWidth] = useState(Number(prefs.imageMaxWidth ?? 720));
  const [stickerSize, setStickerSize] = useState(Number(prefs.stickerSize ?? 64));
  const [spaceImageMax, setSpaceImageMax] = useState(Number(prefs.spaceImageMax ?? 320));
  const [maxBubbles, setMaxBubbles] = useState(Number(ai.maxBubbles ?? 12));
  const [delay, setDelay] = useState(Number(ai.bubbleDelayMs ?? 900));
  const [reasoning, setReasoning] = useState(ai.showReasoning !== false);
  const [quietFrom, setQuietFrom] = useState(String(quiet.from ?? ""));
  const [quietTo, setQuietTo] = useState(String(quiet.to ?? ""));
  const [autoStart, setAutoStart] = useState(false);
  const feed = "https://github.com/Alvin070911/Whale-Chat/releases/latest/download/latest.json";
const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<DecoCatalog | null>(null);
  const [selection, setSelection] = useState<DecoSelection | null>(null);
  const [aiSelection, setAiSelection] = useState<DecoSelection | null>(null);
  const [decoTarget, setDecoTarget] = useState<"pc" | "dsh">("pc");
  // 行为层滑块（存 prefs.ai.behavior，插件通过 GET /behavior 读）
  const [stickers, setStickers] = useState<{ id: string; name: string; mediaId: string }[]>([]);
  const [behavior, setBehavior] = useState<Record<string, number>>({
    ignoreRate: 0.05,
    observeMinMs: 8000,
    observeMaxMs: 25000,
    typoRate: 0.03,
    recallRate: 0.02,
    proactiveMaxPerDay: 2,
    proactiveMinGapMs: 3600000,
    proactiveIdleMs: 2700000,
    momentsAutoMaxPerDay: 1,
    momentsAutoMinGapMs: 14400000,
    momentsAutoQuietStart: 23,
    momentsAutoQuietEnd: 7,
    maxChars: 30,
  });
  const [avatars, setAvatars] = useState<Record<string, string>>({});
  const [motion, setMotionState] = useState<"auto" | "full" | "reduced">(
    ((prefs as { motion?: string }).motion as "auto" | "full" | "reduced") ?? "auto",
  );
  const [decoOn, setDecoOn] = useState((prefs as { decoEnabled?: boolean }).decoEnabled !== false);
  // 日历提醒设置：旧 settings.json 没这些字段时按契约默认值
  const [calendarPopup, setCalendarPopup] = useState(prefs.calendarPopup !== false);
  const [calendarWindowsNotify, setCalendarWindowsNotify] = useState(prefs.calendarWindowsNotify !== false);
  const [calendarChatMode, setCalendarChatMode] = useState<"ai" | "fixed" | "off">(
    prefs.calendarChatMode === "fixed" || prefs.calendarChatMode === "off" ? prefs.calendarChatMode : "ai",
  );
  const [calendarMorningEnabled, setCalendarMorningEnabled] = useState(prefs.calendarMorningEnabled !== false);
  // 节日/节气祝福：独立于早报开关，旧 settings.json 没这个字段时默认开启
  const [calendarFestivalGreetings, setCalendarFestivalGreetings] = useState(
    prefs.calendarFestivalGreetings !== false,
  );
  // 链接卡片：旧 settings.json 没这个字段时默认开启（主机端 prefs.linkCards 同步）
  const [linkCards, setLinkCards] = useState(prefs.linkCards !== false);
  // 翻译来源：默认插件桥接 DSH；可切换 DeepSeek API 密钥直连。密钥只随保存提交，主机不回传。
  const dsPrefs = (prefs.translationDeepseek ?? {}) as {
    hasKey?: boolean;
    keyHint?: string;
    baseUrl?: string;
    model?: string;
  };
  const [translationProvider, setTranslationProvider] = useState<"dsh" | "deepseek">(
    prefs.translationProvider === "deepseek" ? "deepseek" : "dsh",
  );
  const [deepseekKey, setDeepseekKey] = useState("");
  const [showDeepseekKey, setShowDeepseekKey] = useState(false);
  const [deepseekBaseUrl, setDeepseekBaseUrl] = useState(String(dsPrefs.baseUrl ?? "https://api.deepseek.com"));
  const [deepseekModel, setDeepseekModel] = useState(String(dsPrefs.model ?? "deepseek-chat"));
  const [deepseekSavedKey, setDeepseekSavedKey] = useState(dsPrefs.hasKey === true);
  const [deepseekKeyHint, setDeepseekKeyHint] = useState(String(dsPrefs.keyHint ?? ""));
  const [clearDeepseekKey, setClearDeepseekKey] = useState(false);
  const [deepseekTesting, setDeepseekTesting] = useState(false);
  const [deepseekTestOk, setDeepseekTestOk] = useState<boolean | null>(null);
  const [deepseekTestMessage, setDeepseekTestMessage] = useState("");
  const typedDeepseekKey = deepseekKey.trim();
  const deepseekKeyAvailable = typedDeepseekKey.length > 0 || (!clearDeepseekKey && deepseekSavedKey);
  const [calendarMorningTime, setCalendarMorningTime] = useState(
    typeof prefs.calendarMorningTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(prefs.calendarMorningTime)
      ? prefs.calendarMorningTime
      : "08:00",
  );
  const [devices, setDevices] = useState<{ deviceId: string; name: string; pairedAt: number; online: boolean }[]>([]);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [dshPlugin, setDshPlugin] = useState<{
    installed: boolean;
    enabled: boolean;
    error?: string;
    updateAvailable?: boolean;
    bundledVersion?: string;
    installedVersion?: string | null;
  } | null>(null);
  /** 本页刚点过安装/更新：等 DSH Desktop 重启 */
  const [pluginUpdated, setPluginUpdated] = useState(false);
  const [storage, setStorage] = useState<{ mediaCount: number; dirBytes: number; dbBytes: number; orphanCount: number; orphanBytes: number } | null>(null);
  const [holidayInfo, setHolidayInfo] = useState<HolidayInfo | null>(null);
  // 打开设置就会读一次状态：先按「读取中」展示，避免闪一下「读不到」
  const [holidayLoading, setHolidayLoading] = useState(true);
  const [holidayRefreshing, setHolidayRefreshing] = useState(false);
  const [holidayError, setHolidayError] = useState("");

  const reloadDeco = useCallback(() => {
    api
      .deco()
      .then((data) => {
        setCatalog(data.catalog);
        setSelection(data.selection);
        setAiSelection(data.aiSelection ?? data.selection);
        setAvatars(data.avatars ?? {});
      })
      .catch(() => undefined);
  }, []);

  const loadStickers = useCallback(() => {
    return fetchWithToken(getApiBase() + "/stickers")
      .then((response) => response.json())
      .then((data: { stickers?: { id: string; name: string; mediaId: string }[] }) => setStickers(data.stickers ?? []))
      .catch(() => undefined);
  }, []);

  const reloadBehavior = useCallback(() => {
    fetchWithToken(getApiBase() + "/behavior")
      .then((response) => response.json())
      .then((data: Record<string, number>) => setBehavior((current) => ({ ...current, ...data })))
      .catch(() => undefined);
  }, []);

  const reloadStorage = useCallback(() => {
    api.storageStats().then(setStorage).catch(() => setStorage(null));
  }, []);

  const reloadHoliday = useCallback(() => {
    setHolidayLoading(true);
    setHolidayError("");
    api
      .holidayStatus()
      .then((info) => setHolidayInfo(info))
      .catch((error) => setHolidayError(error instanceof Error ? error.message : String(error)))
      .finally(() => setHolidayLoading(false));
  }, []);

  /** 手动强制更新节假日数据：成功后用返回的新状态刷新面板，失败保留旧数据并给出原因。 */
  const refreshHoliday = async () => {
    if (holidayRefreshing) return;
    setHolidayRefreshing(true);
    setHolidayError("");
    try {
      const info = await api.refreshHolidays();
      setHolidayInfo(info);
      // 主机把联网失败也放在 info.lastError 里（不抛异常）；此时旧数据仍可用
      onToast(info.lastError ? "更新未完全成功，已继续使用现有数据" : "节假日数据已更新");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setHolidayError(message);
      onToast("更新失败：" + message);
      // 更新失败时把已有状态重新读回来；旧数据仍然可用
      api.holidayStatus().then(setHolidayInfo).catch(() => undefined);
    } finally {
      setHolidayRefreshing(false);
    }
  };

  useEffect(() => {
    reloadDeco();
    reloadStorage();
    reloadBehavior();
    reloadHoliday();
    void loadStickers();
    window.whale?.loginItemState().then(setAutoStart).catch(() => undefined);
    window.whale?.dshPlugin("status")
      .then((result) => {
        if (result?.status) setDshPlugin(result.status);
        else setDshPlugin({ installed: false, enabled: false, error: result?.reason ?? "检测失败" });
      })
      .catch(() => setDshPlugin({ installed: false, enabled: false, error: "检测失败" }));
  }, [reloadDeco, reloadHoliday]);

  const { upload: doUpload, busy: uploadBusy } = useDecoUpload(reloadDeco);

  /** 当前正在编辑谁的装扮：自己（pc）还是大肥鱼（dsh）。 */
  const activeSelection = decoTarget === "pc" ? selection : aiSelection;

  /** 删掉一个自定义装饰（内置的不能删）。 */
  const removeCustom = async (id: string) => {
    if (!(await askConfirm("删除这个自定义装饰？（已经选了它的会话会回到默认样式）", "删除"))) return;
    try {
      const response = await fetchWithToken(getApiBase() + "/deco/custom?id=" + encodeURIComponent(id), { method: "DELETE" });
      if (!response.ok) throw new Error(await response.text());
      reloadDeco();
      onToast("已删除");
    } catch (error) {
      onToast("删除失败：" + (error instanceof Error ? error.message : String(error)));
    }
  };

  const patchDeco = async (patch: Partial<DecoSelection>) => {
    if (!activeSelection) return;
    const next = { ...activeSelection, ...patch };
    if (decoTarget === "pc") setSelection(next);
    else setAiSelection(next);
    try {
      await api.setDeco(next, decoTarget);
    } catch (error) {
      onToast(error instanceof Error ? error.message : "装扮没保存上");
    }
  };

  /** 换头像：选一张本地图 → 上传 → 记到对应的 owner 上。 */
  const pickAvatar = async (owner: string) => {
    const picked = await window.whale?.openFiles();
    const file = picked?.[0];
    if (!file) return;
    try {
      const mime = /.png$/i.test(file.name)
        ? "image/png"
        : /.webp$/i.test(file.name)
          ? "image/webp"
          : "image/jpeg";
      const uploaded = await api.upload(new Uint8Array(file.data), file.name, mime);
      const result = await api.setAvatar(owner, uploaded.id);
      setAvatars(result.avatars);
      onToast(owner === "dsh" ? "大肥鱼的头像换好了" : "头像换好了");
    } catch (error) {
      onToast(error instanceof Error ? error.message : "头像没换成");
    }
  };

  const resetAvatar = async (owner: string) => {
    try {
      const result = await api.setAvatar(owner, "");
      setAvatars(result.avatars);
      onToast("已恢复默认头像");
    } catch (error) {
      onToast(error instanceof Error ? error.message : "恢复失败");
    }
  };

  /** 测试 DeepSeek 连接：可直接用输入框里未保存的密钥；只发固定探针，不发送聊天内容。 */
  const testDeepseek = async () => {
    if (!deepseekKeyAvailable) {
      setDeepseekTestOk(false);
      setDeepseekTestMessage("请先填写 DeepSeek API 密钥");
      return;
    }
    setDeepseekTesting(true);
    setDeepseekTestMessage("");
    setDeepseekTestOk(null);
    try {
      const result = await api.testDeepSeek({
        ...(typedDeepseekKey ? { apiKey: typedDeepseekKey } : {}),
        baseUrl: deepseekBaseUrl.trim() || undefined,
        model: deepseekModel.trim() || undefined,
      });
      setDeepseekTestOk(true);
      setDeepseekTestMessage(
        "连接成功 · 模型 " + result.model +
          (typeof result.latencyMs === "number" ? " · " + Math.max(0, Math.round(result.latencyMs)) + " ms" : ""),
      );
    } catch (error) {
      setDeepseekTestOk(false);
      setDeepseekTestMessage(error instanceof Error ? error.message : "连接失败");
    } finally {
      setDeepseekTesting(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      // 早报时间必须 HH:mm；非法输入按默认 08:00 保存
      const morningTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(calendarMorningTime) ? calendarMorningTime : "08:00";
      if (morningTime !== calendarMorningTime) setCalendarMorningTime(morningTime);
      // 选 DeepSeek 必须已有保存密钥，或这次填/保留了新密钥
      const nextDeepseekHasKey = typedDeepseekKey.length > 0 || (!clearDeepseekKey && deepseekSavedKey);
      if (translationProvider === "deepseek" && !nextDeepseekHasKey) {
        onToast("选择 DeepSeek 翻译需要先填写 API 密钥");
        return;
      }
      const result = await api.savePrefs({
        deviceName: deviceName.trim() || "这台电脑",
        themeMode: theme,
        accent,
        bubbleRadius: radius,
        fontSize,
        imageMaxWidth,
        stickerSize,
        spaceImageMax,
        ai: { maxBubbles, bubbleDelayMs: delay, showReasoning: reasoning, behavior },
        quiet: { from: quietFrom, to: quietTo },
        motion,
        decoEnabled: decoOn,
        calendarPopup,
        calendarWindowsNotify,
        calendarChatMode,
        calendarMorningEnabled,
        calendarMorningTime: morningTime,
        calendarFestivalGreetings,
        linkCards,
        translationProvider,
        translationDeepseek: {
          ...(typedDeepseekKey ? { apiKey: typedDeepseekKey } : {}),
          ...(clearDeepseekKey && !typedDeepseekKey ? { clearKey: true } : {}),
          baseUrl: deepseekBaseUrl.trim() || "https://api.deepseek.com",
          model: deepseekModel.trim() || "deepseek-chat",
        },
      } as Prefs);
      const root = document.documentElement;
      root.style.setProperty("--image-max-width", (result?.prefs?.imageMaxWidth ?? imageMaxWidth) + "px");
      root.style.setProperty("--sticker-size", (result?.prefs?.stickerSize ?? stickerSize) + "px");
      root.style.setProperty("--space-image-max", (result?.prefs?.spaceImageMax ?? spaceImageMax) + "px");
      window.dispatchEvent(new CustomEvent("whale:prefs", { detail: result?.prefs }));
      if (window.whale) await window.whale.setLoginItem(autoStart);
      // 行为层单独写一份，插件直接读这个，不用重启
      await fetchWithToken(getApiBase() + "/behavior", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(behavior),
      }).catch(() => undefined);
      onPrefs(result.prefs);
      onToast("设置已保存");
      onClose();
    } catch (error) {
      onToast(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  const holidayYearList = holidayYears(holidayInfo?.years);
  const holidaySourceList = holidaySources(holidayInfo?.sources);

  const body = (
      <>
      <div className="dialog wide" onClick={(event) => event.stopPropagation()}>
        <div className="dialog-head">
          <SettingsIcon size={17} />
          <div className="dialog-title">设置</div>
          <div className="dialog-head-note">改完点「保存」，用「返回」回到聊天</div>
        </div>

        <div className="row" style={{ padding: "10px 20px 0", gap: 6 }}>
          {TABS.map((item) => (
            <button
              key={item.id}
              className={"btn" + (tab === item.id ? " primary" : "")}
              style={{ padding: "5px 12px", fontSize: 12, display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => setTab(item.id)}
            >
              <item.Icon size={14} />
              {item.label}
            </button>
          ))}
        </div>

        <div className="dialog-body">
          {tab === "look" && (
            <>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>界面主题</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>跟随系统 / 浅色 / 深色</div>
                </div>
                <div className="row">
                  <button className={"btn" + (theme === "system" ? " primary" : "")} onClick={() => setTheme("system")}>跟随系统</button>
                  <button className={"btn" + (theme === "light" ? " primary" : "")} onClick={() => setTheme("light")}>浅色</button>
                  <button className={"btn" + (theme === "dark" ? " primary" : "")} onClick={() => setTheme("dark")}>深色</button>
                </div>
              </div>
              <div className="row between">
                <div style={{ fontSize: 13 }}>强调色</div>
                <input
                  type="color"
                  value={accent}
                  onChange={(event) => setAccent(event.target.value)}
                  style={{ width: 52, height: 32, borderRadius: 8, border: "1px solid var(--line)", background: "var(--surface)" }}
                />
              </div>
              <div className="field">
                <label>气泡圆角：{radius}px</label>
                <NumberField label="气泡圆角" value={radius} min={0} max={40} step={1} unit="px" onChange={setRadius} />
              </div>
              <div className="field">
                <label>字号：{fontSize}px</label>
                <NumberField label="字号" value={fontSize} min={11} max={20} step={0.5} unit="px" onChange={setFontSize} />
              </div>
              <div className="field">
                <label>图片最大宽度：{imageMaxWidth}px</label>
                <NumberField label="图片最大宽度" value={imageMaxWidth} min={160} max={1600} step={20} unit="px" onChange={setImageMaxWidth} />
              </div>
              <div className="field">
                <label>空间图片最大宽度：{spaceImageMax}px</label>
                <NumberField label="空间图片最大宽度" value={spaceImageMax} min={120} max={800} step={20} unit="px" onChange={setSpaceImageMax} />
              </div>
              <div className="field">
                <label>表情包大小：{stickerSize}px</label>
                <NumberField label="表情包大小" value={stickerSize} min={32} max={256} step={8} unit="px" onChange={setStickerSize} />
              </div>
              <div className="dress-title" style={{ marginTop: 10 }}>链接卡片</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>网址自动变成卡片</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    聊天里的网址自动抓取标题、摘要和缩略图，显示成微信风卡片；关闭后新消息不再抓取、按普通文字发送（已有卡片照旧显示）
                  </div>
                </div>
                <button
                  className={"switch" + (linkCards ? " on" : "")}
                  onClick={() => setLinkCards(!linkCards)}
                  aria-label="链接卡片"
                  aria-pressed={linkCards}
                />
              </div>
            </>
          )}

          {tab === "deco" && (
            <>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>显示装扮</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    关掉后两端都回到原生样式（协议 enable_decoration）
                  </div>
                </div>
                <button
                  className={"switch" + (decoOn ? " on" : "")}
                  onClick={() => setDecoOn(!decoOn)}
                  aria-label="显示装扮"
                />
              </div>

              <div className="dress-title">头像</div>
              <div className="avatar-row">
                {([
                  ["pc", "我", "laptop"],
                  ["dsh", "大肥鱼", "whale"],
                ] as const).map(([owner, label]) => (
                  <div className="avatar-card" key={owner}>
                    <div className="avatar-preview">
                      {avatars[owner] ? (
                        <img src={mediaUrl(avatars[owner])} alt="" />
                      ) : (
                        <span className="avatar-fallback">
                          {owner === "dsh" ? <WhaleLogo size={28} /> : <LaptopIcon size={24} />}
                        </span>
                      )}
                    </div>
                    <div className="avatar-name">{label}</div>
                    <div className="row">
                      <button className="btn" onClick={() => void pickAvatar(owner)}>换头像</button>
                      {avatars[owner] && (
                        <button className="btn" onClick={() => void downloadMedia(avatars[owner]!, label + "-头像.png")}>下载</button>
                      )}
                      {avatars[owner] && (
                        <button className="btn" onClick={() => void resetAvatar(owner)}>默认</button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="row between" style={{ marginTop: 10 }}>
                <div>
                  <div style={{ fontSize: 13 }}>编辑谁的装扮</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    大肥鱼也有自己的一套，不会再借用手机或电脑的
                  </div>
                </div>
                <div className="row">
                  <button
                    className={"btn" + (decoTarget === "pc" ? " primary" : "")}
                    onClick={() => setDecoTarget("pc")}
                  >
                    我
                  </button>
                  <button
                    className={"btn" + (decoTarget === "dsh" ? " primary" : "")}
                    onClick={() => setDecoTarget("dsh")}
                  >
                    大肥鱼
                  </button>
                </div>
              </div>

              <div className="dress-title">聊天背景</div>
              <div className="deco-actions">
                <button className="deco-action" onClick={() => doUpload("background")}>
                  上传背景
                </button>
                {activeSelection?.background && (
                  <button
                    className="deco-action"
                    onClick={() => void downloadMedia(activeSelection.background!, "聊天背景.png")}
                  >
                    下载当前背景
                  </button>
                )}

                <a className="deco-action" href={getApiBase() + "/deco/template/background"} download>
                  模型下载
                </a>
              </div>

              <div className="deco-grid">
                <button
                  className={"deco-card" + (activeSelection?.background === null ? " on" : "")}
                  onClick={() => void patchDeco({ background: null })}
                >
                  <span className="deco-bub" style={{ background: "var(--surface2, #1b2334)", borderRadius: 8 }} />
                  <span className="deco-name">无</span>
                </button>
                {(catalog?.backgrounds ?? [])
                  .filter((item) => item.id !== "bg_none")
                  .map((item) => (
                    <button
                      key={item.id}
                      className={"deco-card" + (activeSelection?.background === item.id ? " on" : "")}
                      onClick={() => void patchDeco({ background: item.id })}
                      onContextMenu={(event) => {
                        if (!item.id.startsWith("custom_")) return;
                        event.preventDefault();
                        void removeCustom(item.id);
                      }}
                    >
                      <span
                        className="deco-bub"
                        style={{
                          borderRadius: 8,
                          background: "linear-gradient(120deg," + item.colors.join(",") + ")",
                        }}
                      />
                      <span className="deco-name">{item.name}</span>
                    </button>
                  ))}
              </div>

              <div className="dress-title">动效</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>动效强度</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    跟随系统时读的是 Windows「减少动画」开关；自己上传的装饰可以右键删除
                  </div>
                </div>
                <div className="row">
                  {(["auto", "full", "reduced"] as const).map((id) => (
                    <button
                      key={id}
                      className={"btn" + (motion === id ? " primary" : "")}
                      onClick={() => setMotionState(id)}
                    >
                      {id === "auto" ? "跟随系统" : id === "full" ? "全开" : "减弱"}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {tab === "sticker" && (
            <>
              <div className="dress-title">表情包（AI 按名字发）</div>
              <div className="deco-actions">
                <button
                  className="deco-action"
                  onClick={async () => {
                    const input = document.createElement("input");
                    input.type = "file";
                    input.accept = "image/png,image/gif,image/webp";
                    input.onchange = async () => {
                      const file = input.files?.[0];
                      if (!file) return;
                      const name = window.prompt("给这张表情包起个名字（AI 会用它调用）", file.name.replace(/\.[^.]+$/, ""));
                      if (!name) return;
                      try {
                        const api = getApiBase();
                        const uploaded = await fetch(api + "/upload?name=" + encodeURIComponent(file.name) + "&mime=" + encodeURIComponent(file.type || "image/png"), {
                          method: "POST",
                          body: await file.arrayBuffer(),
                        }).then((r) => r.json());
                        const created = await fetch(api + "/stickers", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ name, mediaId: uploaded.id }),
                        });
                        if (!created.ok) throw new Error(await created.text());
                        onToast("表情包已添加：" + name);
                        void loadStickers();
                        onStickersChanged?.();
                      } catch (error) {
                        onToast("添加失败：" + (error instanceof Error ? error.message : String(error)));
                      }
                    };
                    input.click();
                  }}
                >
                  上传表情包
                </button>
              </div>
              <div className="deco-grid">
                {stickers.map((item) => (
                  <button
                    key={item.id}
                    className="deco-card"
                    title="右键删除"
                    onContextMenu={async (event) => {
                      event.preventDefault();
                      if (!(await askConfirm("删除表情包「" + item.name + "」？", "删除"))) return;
                      await fetchWithToken(getApiBase() + "/stickers?id=" + encodeURIComponent(item.id), { method: "DELETE" });
                      void loadStickers();
                      onStickersChanged?.();
                    }}
                    onClick={() => undefined}
                  >
                    <span className="deco-thumb">
                      <img src={mediaUrl(item.mediaId)} alt="" />
                    </span>
                    <span className="deco-name">{item.name}</span>
                  </button>
                ))}
                {stickers.length === 0 && <div className="hint">还没有表情包</div>}
              </div>

            </>
          )}


          {tab === "ai" && (
            <>
              <div className="dress-title">翻译来源</div>
              <div className="hint" style={{ textAlign: "left", marginBottom: 8 }}>
                译文只显示在气泡下方给自己看，不发给 AI、不进聊天记录。这里选择由谁来做翻译：
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
                <button
                  type="button"
                  className={"btn" + (translationProvider === "dsh" ? " primary" : "")}
                  style={{ textAlign: "left", whiteSpace: "normal", height: "auto", padding: "10px 12px", lineHeight: 1.5 }}
                  onClick={() => { setTranslationProvider("dsh"); setDeepseekTestMessage(""); setDeepseekTestOk(null); }}
                  aria-pressed={translationProvider === "dsh"}
                >
                  <div style={{ fontSize: 13, fontWeight: 600 }}>插件桥接 DSH</div>
                  <div style={{ fontSize: 11.5, opacity: 0.82, marginTop: 2 }}>走 DSH 插件当前模型，不用额外密钥；需要 DSH 与插件在线。</div>
                </button>
                <button
                  type="button"
                  className={"btn" + (translationProvider === "deepseek" ? " primary" : "")}
                  style={{ textAlign: "left", whiteSpace: "normal", height: "auto", padding: "10px 12px", lineHeight: 1.5 }}
                  onClick={() => { setTranslationProvider("deepseek"); setDeepseekTestMessage(""); setDeepseekTestOk(null); }}
                  aria-pressed={translationProvider === "deepseek"}
                >
                  <div style={{ fontSize: 13, fontWeight: 600 }}>DeepSeek API 密钥</div>
                  <div style={{ fontSize: 11.5, opacity: 0.82, marginTop: 2 }}>主机直接调用 DeepSeek；不需要 DSH 插件在线，只把待译文本发出去。</div>
                </button>
              </div>
              {translationProvider === "dsh" ? (
                <div className="hint" style={{ textAlign: "left", marginBottom: 10, color: health?.pluginOnline ? undefined : "#d97706" }}>
                  {health?.pluginOnline ? "DSH 插件在线：当前翻译可用。" : "DSH 插件不在线：插件桥接翻译暂时不可用；可改选 DeepSeek，或等插件上线。"}
                </div>
              ) : (
                <>
                  <div className="field">
                    <label>DeepSeek API 密钥</label>
                    <div className="row">
                      <input
                        type={showDeepseekKey ? "text" : "password"}
                        value={deepseekKey}
                        onChange={(event) => { setDeepseekKey(event.target.value); setDeepseekTestMessage(""); setDeepseekTestOk(null); }}
                        placeholder={
                          deepseekSavedKey && !clearDeepseekKey
                            ? "已保存 " + deepseekKeyHint + "（留空保持不变）"
                            : clearDeepseekKey && deepseekSavedKey
                              ? "保存后将清除已保存密钥，请填新密钥"
                              : "sk-..."
                        }
                        autoComplete="off"
                        spellCheck={false}
                        aria-label="DeepSeek API 密钥"
                      />
                      <button className="btn" onClick={() => setShowDeepseekKey(!showDeepseekKey)} type="button">
                        {showDeepseekKey ? "隐藏" : "显示"}
                      </button>
                    </div>
                    <div className="row" style={{ flexWrap: "wrap" }}>
                      <button className="btn" type="button" onClick={() => void testDeepseek()} disabled={deepseekTesting || !deepseekKeyAvailable}>
                        {deepseekTesting ? "测试中…" : "测试连接"}
                      </button>
                      {deepseekSavedKey && !clearDeepseekKey && (
                        <button
                          className="btn"
                          type="button"
                          onClick={() => { setClearDeepseekKey(true); setDeepseekKey(""); setDeepseekTestMessage(""); setDeepseekTestOk(null); }}
                        >
                          清除已保存密钥
                        </button>
                      )}
                      {deepseekSavedKey && clearDeepseekKey && (
                        <button
                          className="btn"
                          type="button"
                          onClick={() => { setClearDeepseekKey(false); setDeepseekTestMessage(""); setDeepseekTestOk(null); }}
                        >
                          撤销清除
                        </button>
                      )}
                      <span className="hint" style={{ textAlign: "left" }}>
                        {typedDeepseekKey ? "保存后使用新密钥" : deepseekKeyAvailable ? "已保存密钥 " + deepseekKeyHint : "尚未配置密钥"}
                      </span>
                    </div>
                    {deepseekTestMessage && (
                      <div className="hint" style={{ textAlign: "left", color: deepseekTestOk ? "#15803d" : "#dc2626" }}>
                        {(deepseekTestOk ? "✓ " : "✗ ") + deepseekTestMessage}
                      </div>
                    )}
                    <div className="hint" style={{ textAlign: "left" }}>
                      密钥只保存在这台电脑的数据目录（translation-deepseek.key），不会随聊天记录发送、不会下发给手机；测试连接只发一条固定探针，不发送聊天内容。
                    </div>
                  </div>
                  <div className="field">
                    <label>接口地址（一般不用改）</label>
                    <input value={deepseekBaseUrl} onChange={(event) => setDeepseekBaseUrl(event.target.value)} placeholder="https://api.deepseek.com" spellCheck={false} />
                  </div>
                  <div className="field">
                    <label>模型（一般不用改）</label>
                    <input value={deepseekModel} onChange={(event) => setDeepseekModel(event.target.value)} placeholder="deepseek-chat" spellCheck={false} />
                  </div>
                  <div className="hint" style={{ textAlign: "left", marginBottom: 10, color: deepseekKeyAvailable ? undefined : "#d97706" }}>
                    {deepseekKeyAvailable ? "DeepSeek 直连：主机直接调用接口，不依赖 DSH 插件在线。" : "填写 API 密钥后才能选择并保存 DeepSeek 翻译。"}
                  </div>
                </>
              )}
              <div style={{ height: 1, background: "var(--line)", margin: "12px 0" }} />
              <div className="dress-title">拟人（行为层）</div>
              <div className="hint" style={{ textAlign: "left", marginBottom: 8 }}>
                制造"不完美"：会走神、会犹豫、会手滑、会撤回。改完点保存，插件 10 秒内生效。
              </div>
              <NumberField
                label="走神不回"
                value={behavior.ignoreRate ?? 0.05}
                min={0}
                max={0.2}
                step={0.01}
                format={(v) => Math.round(v * 100) + "%"}
                onChange={(v) => setBehavior((current) => ({ ...current, ignoreRate: v }))}
              />
              <NumberField
                label="观望最短"
                value={(behavior.observeMinMs ?? 8000) / 1000}
                min={0}
                max={40}
                step={0.5}
                unit="秒"
                onChange={(v) => setBehavior((current) => ({ ...current, observeMinMs: v * 1000 }))}
              />
              <NumberField
                label="观望最长"
                value={(behavior.observeMaxMs ?? 25000) / 1000}
                min={0}
                max={60}
                step={0.5}
                unit="秒"
                onChange={(v) => setBehavior((current) => ({ ...current, observeMaxMs: v * 1000 }))}
              />
              <NumberField
                label="手滑打错字"
                value={behavior.typoRate ?? 0.03}
                min={0}
                max={0.1}
                step={0.01}
                format={(v) => Math.round(v * 100) + "%"}
                onChange={(v) => setBehavior((current) => ({ ...current, typoRate: v }))}
              />
              <NumberField
                label="发完撤回"
                value={behavior.recallRate ?? 0.02}
                min={0}
                max={0.1}
                step={0.01}
                format={(v) => Math.round(v * 100) + "%"}
                onChange={(v) => setBehavior((current) => ({ ...current, recallRate: v }))}
              />
              <NumberField
                label="主动开口 / 天"
                value={behavior.proactiveMaxPerDay ?? 2}
                min={0}
                max={6}
                step={1}
                format={(v) => (v === 0 ? "关闭" : v + " 次")}
                onChange={(v) => setBehavior((current) => ({ ...current, proactiveMaxPerDay: v }))}
              />
              <NumberField
                label="两次主动间隔"
                value={Math.round((behavior.proactiveMinGapMs ?? 3600000) / 60000)}
                min={10}
                max={180}
                step={5}
                unit="分钟"
                onChange={(v) => setBehavior((current) => ({ ...current, proactiveMinGapMs: v * 60000 }))}
              />
              <NumberField
                label="安静多久才主动"
                value={Math.round((behavior.proactiveIdleMs ?? 2700000) / 60000)}
                min={10}
                max={180}
                step={5}
                unit="分钟"
                onChange={(v) => setBehavior((current) => ({ ...current, proactiveIdleMs: v * 60000 }))}
              />
              <NumberField
                label="单条字数上限"
                value={behavior.maxChars ?? 30}
                min={10}
                max={80}
                step={5}
                unit="字"
                onChange={(v) => setBehavior((current) => ({ ...current, maxChars: v }))}
              />

              <div className="dress-title">自动发说说</div>
              <div className="hint" style={{ textAlign: "left", marginBottom: 8 }}>
                大肥鱼每天会自己发空间说说（只在鲸聊客户端开着、DSH 插件在线时运行）。默认每天 1 条、间隔 4 小时、23:00–07:00 不发；0 = 关闭。
              </div>
              <NumberField
                label="自动发说说 / 天"
                value={behavior.momentsAutoMaxPerDay ?? 1}
                min={0}
                max={6}
                step={1}
                format={(v) => (v === 0 ? "关闭" : v + " 条")}
                onChange={(v) => setBehavior((current) => ({ ...current, momentsAutoMaxPerDay: v }))}
              />
              <NumberField
                label="两条自动说说间隔"
                value={Math.round((behavior.momentsAutoMinGapMs ?? 14400000) / 60000)}
                min={60}
                max={1440}
                step={30}
                unit="分钟"
                onChange={(v) => setBehavior((current) => ({ ...current, momentsAutoMinGapMs: v * 60000 }))}
              />
              <NumberField
                label="安静时段开始"
                value={behavior.momentsAutoQuietStart ?? 23}
                min={0}
                max={23}
                step={1}
                unit="点"
                onChange={(v) => setBehavior((current) => ({ ...current, momentsAutoQuietStart: v }))}
              />
              <NumberField
                label="安静时段结束"
                value={behavior.momentsAutoQuietEnd ?? 7}
                min={0}
                max={23}
                step={1}
                unit="点"
                onChange={(v) => setBehavior((current) => ({ ...current, momentsAutoQuietEnd: v }))}
              />
              <div className="hint" style={{ textAlign: "left", marginBottom: 8 }}>
                安静时段里不会自动发；开始和结束相同 = 不设安静时段。主人明确说「发个说说」时不受这里限制。
              </div>

              <div className="dress-title">人格</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>大肥鱼的性格和说话方式</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    人格卡 Markdown：可以直接编辑，也可以导入 .md，或用「人格选择题」生成；改完对新会话立刻生效
                  </div>
                </div>
                <div className="row">
                  <a className="deco-action" href={getApiBase() + "/persona/template"} download title="下载新的人格卡参考（Markdown）">
                    下载参考模板
                  </a>
                  <button className="btn" onClick={() => onEditPersona?.()}>
                    编辑人格
                  </button>
                </div>
              </div>
              <div className="field">
                <NumberField label="一次最多几条消息" value={maxBubbles} min={1} max={12} step={1} unit=" 条" onChange={setMaxBubbles} />
                <div className="hint" style={{ textAlign: "left" }}>
                  AI 每换一行就是一条消息；超过这个数会合并
                </div>
              </div>
              <div className="field">
                <NumberField label="每条之间停顿" value={delay} min={100} max={5000} step={100} unit=" ms" onChange={setDelay} />
                <div className="hint" style={{ textAlign: "left" }}>实际间隔会在这个值附近随机浮动</div>
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>显示思考过程</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>关掉之后 AI 回复不带 reasoning</div>
                </div>
                <button className={"switch" + (reasoning ? " on" : "")} onClick={() => setReasoning(!reasoning)} aria-label="显示思考过程" />
              </div>
              <div className="field">
                <label>DSH 插件（聊天直接跑在 DSH 里）</label>
                <div className="row between">
                  <span style={{ fontSize: 12.5, color: dshPlugin?.enabled ? "#37d67a" : "var(--muted)" }}>
                    {dshPlugin === null
                      ? "检查中…"
                      : dshPlugin.error
                        ? "检测不到：" + dshPlugin.error
                        : dshPlugin.updateAvailable
                          ? "插件需要更新" +
                            (dshPlugin.installedVersion && dshPlugin.bundledVersion
                              ? "（v" + dshPlugin.installedVersion + " → v" + dshPlugin.bundledVersion + "）"
                              : "（当前安装包内置新版）")
                          : dshPlugin?.installed && (pluginNeedsRestart || pluginUpdated)
                            ? "已更新，重启 DSH Desktop 后生效"
                            : health?.pluginOnline
                              ? "已安装 · 在线"
                              : dshPlugin.enabled
                                ? "已安装（等 DSH 重启 / 插件未连上）"
                              : dshPlugin.installed
                                ? "已拷贝，未启用"
                                : "未安装"}
                  </span>
                  <div className="row">
                    <button
                      className="btn"
                      onClick={async () => {
                        const wasInstalled = Boolean(dshPlugin?.installed);
                        const result = await window.whale?.dshPlugin("install");
                        if (result?.ok) {
                          setPluginUpdated(true);
                          onToast(wasInstalled ? "插件已更新，重启 DSH Desktop 生效" : "插件已装好，重启 DSH Desktop 生效");
                          const next = await window.whale?.dshPlugin("status");
                          if (next?.status) setDshPlugin(next.status);
                        } else {
                          onToast((wasInstalled ? "更新失败：" : "安装失败：") + (result?.reason ?? ""));
                        }
                      }}
                    >
                      {dshPlugin?.updateAvailable ? "更新" : "安装"}
                    </button>
                    <button
                      className="btn"
                      onClick={async () => {
                        const result = await window.whale?.dshPlugin("remove");
                        if (result?.ok) {
                          setPluginUpdated(false);
                          onToast("插件已卸载");
                          const next = await window.whale?.dshPlugin("status");
                          if (next?.status) setDshPlugin(next.status);
                        }
                      }}
                    >
                      卸载
                    </button>
                  </div>
                </div>
                <div className="hint" style={{ textAlign: "left" }}>
                  现在 AI 只走这条路：插件跑在 DSH 本体里，手里有全部工具（画图、语音、浏览器、文件）。
                  主机不再另起 headless 进程，没装插件时 AI 会话不会回复。
                </div>
              </div>

            </>
          )}

          {tab === "notify" && (
            <>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>免打扰时段</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>这段时间手机不弹通知（留空表示不启用）</div>
                </div>
              </div>
              <div className="row">
                <input
                  value={quietFrom}
                  onChange={(event) => setQuietFrom(event.target.value)}
                  placeholder="23:00"
                  style={{ width: 90, background: "var(--surface)", border: "1px solid var(--line)", borderRadius: 10, padding: "8px 10px" }}
                />
                <span style={{ color: "var(--muted)" }}>—</span>
                <input
                  value={quietTo}
                  onChange={(event) => setQuietTo(event.target.value)}
                  placeholder="08:00"
                  style={{ width: 90, background: "var(--surface)", border: "1px solid var(--line)", borderRadius: 10, padding: "8px 10px" }}
                />
              </div>
              <div className="hint" style={{ textAlign: "left" }}>
                这个时段只有手机端生效：不弹通知，消息照收
              </div>
            </>
          )}

          {tab === "calendar" && (
            <>
              <div className="dress-title">到点提醒</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>应用内提醒弹窗</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    到点在鲸聊里弹出提醒；窗口在托盘或最小化时也会自动弹出来
                  </div>
                </div>
                <button
                  className={"switch" + (calendarPopup ? " on" : "")}
                  onClick={() => setCalendarPopup(!calendarPopup)}
                  aria-label="应用内提醒弹窗"
                />
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>Windows 系统通知（静音）</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    到点弹一条不响的系统通知，点击直接打开日历对应日期；普通消息仍然不弹系统通知；错过的提醒不补发
                  </div>
                </div>
                <button
                  className={"switch" + (calendarWindowsNotify ? " on" : "")}
                  onClick={() => setCalendarWindowsNotify(!calendarWindowsNotify)}
                  aria-label="Windows 系统通知"
                />
              </div>

              <div className="dress-title">到点聊天提醒</div>
              <div className="hint" style={{ textAlign: "left", marginBottom: 8 }}>
                提醒到点时，除了弹窗，还让大肥鱼在聊天里说一声。AI 生成只在 DSH 插件在线时调用；插件离线或正忙会自动退回固定文案，不会漏提醒。
              </div>
              <div className="cal-radio-group" role="radiogroup" aria-label="到点聊天提醒">
                {(
                  [
                    ["ai", "AI 生成一句", "插件在线时让大肥鱼按她的口吻提醒；失败或超时退回固定文案"],
                    ["fixed", "固定文案", "直接发「⏰ 提醒：…」，不调用模型，手机也能收到"],
                    ["off", "不发", "只在应用内弹窗和系统通知里提醒，聊天里不打扰"],
                  ] as const
                ).map(([id, label, desc]) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={calendarChatMode === id}
                    className={"cal-radio" + (calendarChatMode === id ? " on" : "")}
                    onClick={() => setCalendarChatMode(id)}
                  >
                    <span className="cal-radio-dot" />
                    <span className="cal-radio-text">
                      <strong>{label}</strong>
                      <em>{desc}</em>
                    </span>
                  </button>
                ))}
              </div>

              <div className="dress-title">每天早报</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>每天早上播报今天的安排</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    只在鲸聊运行时生效；当天有安排才播报安排，节日/节气祝福由下面开关单独控制；当天只发一次，12:00 前打开会补发。插件在线用 AI 播报，否则发固定摘要
                  </div>
                </div>
                <button
                  className={"switch" + (calendarMorningEnabled ? " on" : "")}
                  onClick={() => setCalendarMorningEnabled(!calendarMorningEnabled)}
                  aria-label="每天早报"
                />
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>早报时间</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    默认 08:00（主机本地时间）
                  </div>
                </div>
                <input
                  type="time"
                  className="cal-time-input"
                  value={calendarMorningTime}
                  disabled={!calendarMorningEnabled}
                  onChange={(event) => setCalendarMorningTime(event.target.value || "08:00")}
                  aria-label="早报时间"
                />
              </div>

              <div className="dress-title">节日 / 节气祝福</div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>节日/节气当天送祝福</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                    独立于早报开关：当天是法定节假日、传统节日、二十四节气或常见公历节日时，大肥鱼会在聊天里送 1–2 句祝福；没有日程也会送，AI 离线时用固定文案。
                  </div>
                </div>
                <button
                  className={"switch" + (calendarFestivalGreetings ? " on" : "")}
                  onClick={() => setCalendarFestivalGreetings(!calendarFestivalGreetings)}
                  aria-label="节日/节气祝福"
                  aria-pressed={calendarFestivalGreetings}
                />
              </div>

              <div className="dress-title">节假日数据</div>
              <div className="holiday-panel">
                <div className="holiday-panel-head">
                  <div className="holiday-panel-intro">
                    <div className="holiday-panel-title">法定节假日与调休</div>
                    <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                      月历里的节日、节气与「休/班」角标来自内置数据（2024–2027）和公开日历数据；启动后及每天自动检查当前/下一年，只下载公开节假日数据，不上传聊天内容。
                    </div>
                  </div>
                  <button
                    className="btn"
                    disabled={holidayRefreshing || holidayLoading}
                    onClick={() => void refreshHoliday()}
                    title="立即从公开数据源更新当前年和下一年的节假日安排"
                  >
                    {holidayRefreshing ? "更新中…" : "立即更新"}
                  </button>
                </div>
                {holidayInfo ? (
                  <div className="holiday-status">
                    <div className="holiday-status-row">
                      <span className="holiday-status-label">覆盖年份</span>
                      <span className="holiday-status-value">
                        {holidayYearList.length > 0
                          ? holidayYearList.map((year) => (
                              <span key={year} className="holiday-year-chip">{year}</span>
                            ))
                          : "暂无数据"}
                      </span>
                    </div>
                    <div className="holiday-status-row">
                      <span className="holiday-status-label">最近更新</span>
                      <span className="holiday-status-value">{holidayUpdatedText(holidayInfo.updatedAt)}</span>
                    </div>
                    <div className="holiday-status-row">
                      <span className="holiday-status-label">数据来源</span>
                      <span className="holiday-status-value">
                        {holidaySourceList.length > 0
                          ? holidaySourceList.map((source) => (
                              <span key={source} className="holiday-source-chip">{source}</span>
                            ))
                          : "内置数据"}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="holiday-status holiday-status-empty">
                    {holidayLoading ? "正在读取节假日数据状态…" : "暂时读不到节假日数据状态"}
                  </div>
                )}
                {holidayInfo?.lastError && (
                  <div className="holiday-error">上次更新失败：{holidayInfo.lastError}（已继续使用现有数据）</div>
                )}
                {holidayError && holidayError !== holidayInfo?.lastError && (
                  <div className="holiday-error">
                    {holidayInfo ? "更新失败：" : "读取失败："}{holidayError}
                    {holidayInfo ? "（已继续使用现有数据）" : ""}
                    {!holidayInfo && (
                      <button className="holiday-retry-btn" onClick={() => reloadHoliday()}>重试</button>
                    )}
                  </div>
                )}
              </div>

              <div className="hint" style={{ textAlign: "left", marginTop: 4, lineHeight: 1.8 }}>
                提醒只在鲸聊运行时触发；完全退出后错过的，下次打开会补看（超过 7 天的只留在日历里，不再弹窗）。
                「不发」只关到点聊天提醒，不影响早报；早报和节日/节气祝福由上面的开关分别控制。
              </div>
            </>
          )}

          {tab === "conn" && (
            <>
              <BackupPanel onToast={onToast} />
              <div className="dress-title">数据</div>
              <div className="row" style={{ gap: 8, marginBottom: 14 }}>
                <button
                  className="btn"
                  onClick={async () => {
                    const response = await fetchWithToken(getApiBase() + "/export?format=json");
                    const buffer = new Uint8Array(await response.arrayBuffer());
                    const saved = await window.whale?.saveFile({ name: "鲸聊记录.json", data: buffer });
                    onToast(saved ? "已导出 JSON" : "已取消");
                  }}
                >
                  导出 JSON
                </button>
                <button
                  className="btn"
                  onClick={async () => {
                    const response = await fetchWithToken(getApiBase() + "/export?format=txt");
                    const buffer = new Uint8Array(await response.arrayBuffer());
                    const saved = await window.whale?.saveFile({ name: "鲸聊记录.txt", data: buffer });
                    onToast(saved ? "已导出 TXT" : "已取消");
                  }}
                >
                  导出 TXT
                </button>
                <button
                  className="btn"
                  onClick={async () => {
                    try {
                      const [state, devices, logs] = await Promise.all([
                        api.state(),
                        api.devices(),
                        api.logs(400),
                      ]);
                      const report = [
                        "=== 鲸聊诊断 ===",
                        "时间: " + new Date().toLocaleString("zh-CN"),
                        "版本: " + ((await window.whale?.info())?.version ?? "unknown"),
                        "平台: " + navigator.platform,
                        "",
                        "--- 状态 ---",
                        JSON.stringify(state, null, 2),
                        "",
                        "--- 设备 ---",
                        JSON.stringify(devices, null, 2),
                        "",
                        "--- 日志 (" + logs.lines.length + " 行, " + logs.path + ") ---",
                        logs.lines.join("\n"),
                      ].join("\n");
                      const buffer = new TextEncoder().encode(report);
                      const saved = await window.whale?.saveFile({ name: "鲸聊诊断.txt", data: buffer });
                      onToast(saved ? "诊断包已导出" : "已取消");
                    } catch (error) {
                      onToast(error instanceof Error ? error.message : "导出失败");
                    }
                  }}
                >
                  导出诊断
                </button>
                <button
                  className="btn"
                  onClick={async () => {
                    const logs = await api.logs(80);
                    setLogLines(logs.lines);
                    setLogOpen(true);
                  }}
                >
                  查看日志
                </button>
              </div>
              <div className="field">
                <label>这台电脑的名字（手机看到的）</label>
                <input value={deviceName} onChange={(event) => setDeviceName(event.target.value)} />
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontSize: 13 }}>开机自启</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>登录 Windows 后自动打开（最小化到托盘）</div>
                </div>
                <button className={"switch" + (autoStart ? " on" : "")} onClick={() => setAutoStart(!autoStart)} aria-label="开机自启" />
              </div>
              <div className="field">
                <label>自动更新（官方 Release）</label>
                <div className="row">
                  <input
                    value={feed}
                    style={{ flex: 1 }}
                  />
                  <button
                    className="btn"
                    disabled={updating}
                    onClick={async () => {
                      if (!window.whale) {
                        onToast("浏览器里没有更新能力");
                        return;
                      }
                      setUpdating(true);
                      try {
                        const result = await window.whale.checkUpdate(feed.trim());
                        if (!result.ok) onToast("更新失败：" + (result.reason ?? ""));
                        else if (result.upToDate) onToast("已经是最新版本 " + (result.version ?? ""));
                        else if (result.updated) onToast("正在安装 " + (result.version ?? "") + "…");
                      } finally {
                        setUpdating(false);
                      }
                    }}
                  >
                    {updating ? "检查中…" : "检查更新"}
                  </button>
                </div>
              </div>
              <div className="field">
                <label>数据目录</label>
                <input readOnly value={health?.dataDir ?? ""} style={{ fontSize: 11.5, color: "var(--muted)" }} />
              </div>

              <div className="field">
                <label>数据安全</label>
                <div className="hint" style={{ textAlign: "left", marginTop: 2, lineHeight: 1.8 }}>
                  <div>
                    数据库自检：
                    <span style={{ color: health?.db?.integrity === "ok" ? "var(--accent)" : "var(--danger)" }}>
                      {health?.db?.integrity ?? "未知"}
                    </span>
                    ，已有备份 {health?.db?.backups ?? 0} 份
                  </div>
                  <div>
                    最近备份：
                    {health?.db?.lastBackupAt
                      ? new Date(health.db.lastBackupAt).toLocaleString("zh-CN")
                      : "还没有（启动时自动生成数据库快照，仅数据库、保留 7 份；完整备份请用上方「一键备份」）"}
                  </div>
                </div>
              </div>

              <div className="row between" style={{ marginTop: 4 }}>
                <div>
                  <div style={{ fontSize: 13 }}>手机连不上电脑 / 发不出图片语音</div>
                  <div className="hint" style={{ textAlign: "left", marginTop: 2, lineHeight: 1.7 }}>
                    多半是 Windows 防火墙：电脑 Wi-Fi 被识别成「公用」、或以前加过拦截规则时会拦 47800-47802。
                    点右边会删掉歪规则、对所有网络类型放行（会弹一次管理员确认）。
                  </div>
                </div>
                <button
                  className="btn"
                  onClick={async () => {
                    const result = await window.whale?.openFirewall();
                    if (result?.ok) {
                      onToast(result.elevated ? "已修复（管理员权限已确认），手机重新连一次" : "已修复：47800-47802 已放行");
                    } else {
                      onToast("没修好：" + (result?.reason ?? "未知错误"));
                    }
                  }}
                >
                  修复手机连接
                </button>
              </div>

              <div className="dress-title" style={{ marginTop: 6 }}>已配对设备</div>
              <div className="device-list">
                {devices.length === 0 && <div className="hint" style={{ textAlign: "left" }}>还没有设备</div>}
                {devices.map((device) => (
                  <div className="device-row" key={device.deviceId}>
                    <span className={"device-dot" + (device.online ? " on" : "")} />
                    <div className="device-main">
                      <div>{device.name}</div>
                      <div className="hint" style={{ textAlign: "left" }}>
                        {device.online ? "在线" : "离线"} · 配对于 {new Date(device.pairedAt).toLocaleDateString("zh-CN")}
                      </div>
                    </div>
                    <button
                      className="btn danger"
                      onClick={async () => {
                        await api.unpairDevice(device.deviceId);
                        setDevices((current) => current.filter((item) => item.deviceId !== device.deviceId));
                        onToast("已解除：" + device.name);
                      }}
                    >
                      解除
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {logOpen && (
          <div className="log-panel">
            <div className="row between" style={{ marginBottom: 6 }}>
              <strong style={{ fontSize: 12.5 }}>最近日志（{logLines.length} 行）</strong>
              <button className="btn" onClick={() => setLogOpen(false)}>关闭</button>
            </div>
            <pre className="log-body">{logLines.join("\n") || "（空）"}</pre>
          </div>
        )}

        {tab === "conn" && (
          <>
            <div className="dress-title">聊天记录</div>
            <div className="row between">
              <div>
                <div style={{ fontSize: 13 }}>导出聊天文本（非完整备份）</div>
                <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                  仅会话消息文本，不含图片/语音/文件、日记、日历、设置与人格卡；换电脑请用上方「一键备份」。HTML 适合直接打开看
                </div>
              </div>
              <div className="row">
                <button
                  className="btn"
                  onClick={() => window.open(getApiBase() + "/export?format=json", "_blank")}
                >
                  导出 JSON
                </button>
                <button
                  className="btn"
                  onClick={() => window.open(getApiBase() + "/export?format=html", "_blank")}
                >
                  导出 HTML
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    const input = document.createElement("input");
                    input.type = "file";
                    input.accept = ".json,application/json";
                    input.onchange = async () => {
                      const file = input.files?.[0];
                      if (!file) return;
                      if (!(await askConfirm("导入 " + file.name + "？已存在的消息会自动跳过。", "导入"))) return;
                      try {
                        const response = await fetchWithToken(getApiBase() + "/import", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: await file.text(),
                        });
                        const result = (await response.json()) as {
                          conversations?: number;
                          messages?: number;
                          skipped?: number;
                          error?: string;
                        };
                        if (result.error) throw new Error(result.error);
                        onToast(
                          "导入完成：会话 +" + (result.conversations ?? 0) + "，消息 +" + (result.messages ?? 0) +
                            "，跳过 " + (result.skipped ?? 0),
                        );
                      } catch (error) {
                        onToast("导入失败：" + (error instanceof Error ? error.message : String(error)));
                      }
                    };
                    input.click();
                  }}
                >
                  导入 JSON
                </button>
              </div>
            </div>

            <div className="dress-title">存储</div>
            <div className="row between" style={{ alignItems: "flex-start" }}>
              <div>
                <div style={{ fontSize: 13 }}>
                  {storage
                    ? `媒体 ${storage.mediaCount} 个 · 占用 ${(storage.dirBytes / 1048576).toFixed(1)} MB`
                    : "统计中…"}
                </div>
                <div className="hint" style={{ textAlign: "left", marginTop: 2 }}>
                  {storage && storage.orphanCount > 0
                    ? `其中 ${storage.orphanCount} 个（${(storage.orphanBytes / 1048576).toFixed(1)} MB）已经没有消息引用，可以清掉`
                    : "数据库 " + (storage ? (storage.dbBytes / 1048576).toFixed(1) : "0") + " MB"}
                </div>
              </div>
              <div className="row">
                <button className="btn" onClick={reloadStorage}>
                  刷新
                </button>
                <button
                  className="btn"
                  disabled={!storage || storage.orphanCount === 0}
                  onClick={async () => {
                    if (!(await askConfirm("清掉没有被任何消息引用的媒体文件？删除后聊天里的图片/视频会变成占位。", "清理"))) return;
                    try {
                      const result = await api.cleanStorage();
                      onToast(`清掉 ${result.removed} 个，释放 ${(result.freedBytes / 1048576).toFixed(1)} MB`);
                      reloadStorage();
                    } catch (error) {
                      onToast("清理失败：" + (error instanceof Error ? error.message : String(error)));
                    }
                  }}
                >
                  清理孤儿媒体
                </button>
              </div>
            </div>
          </>
        )}

        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>{inline ? "返回" : "取消"}</button>
          <button className="btn primary" disabled={busy} onClick={() => void save()}>保存</button>
        </div>
      </div>
      </>
  );

  // 设置就是一整页，不用弹窗、也没有右上角的叉
  return <div className="settings-page">{body}</div>;
}
