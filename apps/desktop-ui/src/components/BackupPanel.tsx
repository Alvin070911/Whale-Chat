import { useCallback, useEffect, useRef, useState } from "react";
import { api, type BackupCreateResult, type BackupInspectResult, type BackupStatus, type BackupSummary } from "../api";
import { askConfirm } from "../confirm";
import { describeBackupIncludes, formatBackupBytes, planBackupOptions, restoreCaveats } from "../backup-policy";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(ts: number | undefined | null): string {
  if (!ts || !Number.isFinite(ts)) return "未知";
  try { return new Date(ts).toLocaleString("zh-CN"); } catch { return String(ts); }
}

const COUNT_LABELS: Array<[keyof BackupSummary["counts"], string]> = [
  ["conversations", "会话"],
  ["messages", "消息"],
  ["media", "媒体记录"],
  ["diaries", "日记"],
  ["calendar", "日历条目"],
  ["peers", "已配对设备"],
  ["moments", "说说"],
  ["photos", "相册照片"],
  ["stickers", "表情包"],
  ["decoCustom", "自定义装扮"],
];

/**
 * 设置 → 数据与备份：完整备份/恢复入口。
 * 单文件 .whalebackup；文件选择/保存由 Electron IPC 中转，host 负责加密、校验与安全换入。
 */
export default function BackupPanel({ onToast }: { onToast: (text: string) => void }) {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [mode, setMode] = useState<"backup" | "restore" | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  // 创建备份
  const [encrypt, setEncrypt] = useState(true);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [includeIdentity, setIncludeIdentity] = useState(true);
  const [includeApiKeys, setIncludeApiKeys] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // 恢复备份
  const [picked, setPicked] = useState<{ file: string; originalName: string; bytes: number } | null>(null);
  const [inspected, setInspected] = useState<BackupInspectResult | null>(null);
  const [restorePassword, setRestorePassword] = useState("");
  const [prepared, setPrepared] = useState<{ stagingId: string; summary: BackupSummary } | null>(null);
  const preparedRef = useRef<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.backupStatus());
      setStatusError("");
    } catch (cause) {
      setStatusError(errorText(cause));
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // 离开设置页/组件卸载时，丢弃尚未确认的暂存（已确认的 pending 不受影响）。
  useEffect(() => () => {
    const stagingId = preparedRef.current;
    preparedRef.current = null;
    if (stagingId) void api.backupCancel(stagingId).catch(() => undefined);
  }, []);

  const desktopAvailable = typeof window !== "undefined" &&
    typeof window.whale?.backupSave === "function" &&
    typeof window.whale?.backupPick === "function" &&
    typeof window.whale?.backupRestart === "function";

  const resetBackupForm = () => {
    setEncrypt(true);
    setPassword("");
    setConfirmPassword("");
    setIncludeIdentity(true);
    setIncludeApiKeys(false);
    setShowPassword(false);
  };

  const resetRestore = () => {
    preparedRef.current = null;
    setPrepared(null);
    setPicked(null);
    setInspected(null);
    setRestorePassword("");
  };

  const startBackup = async () => {
    setError("");
    if (!desktopAvailable) {
      setError("完整备份需要在鲸聊桌面客户端中进行（浏览器调试模式无法选择保存位置）");
      return;
    }
    const planned = planBackupOptions({ encrypt, password, confirmPassword, includeDeviceIdentity: includeIdentity, includeApiKeys });
    if (!planned.ok) { setError(planned.error); return; }
    setBusy("正在收集数据库快照、媒体、设置与人格卡并打包…（文件较大时可能需要几分钟，请勿关闭鲸聊）");
    let created: BackupCreateResult | null = null;
    try {
      created = await api.backupCreate(planned.plan);
      const saved = await window.whale!.backupSave({ file: created.file, name: created.suggestedName });
      if (saved.ok && saved.path) {
        onToast("完整备份已保存：" + saved.path);
        resetBackupForm();
        setMode(null);
        const revealPromise = window.whale?.reveal?.(saved.path);
        if (revealPromise) void revealPromise.catch(() => undefined);
      } else if (saved.canceled) {
        onToast("已取消保存备份");
      } else {
        setError(saved.reason ?? "保存备份失败");
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      if (created) { try { await api.backupDiscard(created.file); } catch { /* best effort */ } }
      setBusy("");
      void refreshStatus();
    }
  };

  const pickBackup = async () => {
    setError("");
    if (!desktopAvailable) {
      setError("从备份恢复需要在鲸聊桌面客户端中进行（浏览器调试模式无法选择文件）");
      return;
    }
    setRestorePassword("");
    setPrepared(null);
    preparedRef.current = null;
    setInspected(null);
    setBusy("正在选择备份文件…");
    try {
      const result = await window.whale!.backupPick();
      if (!result.ok || !result.file) {
        if (!result.canceled && result.reason) setError(result.reason);
        return;
      }
      setPicked({ file: result.file, originalName: result.originalName ?? "备份文件", bytes: result.bytes ?? 0 });
      setBusy("正在读取备份信息（未改动任何现有数据）…");
      try {
        setInspected(await api.backupInspect(result.file));
      } catch (cause) {
        setPicked(null);
        setInspected(null);
        setError(errorText(cause));
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  };

  const prepareRestore = async () => {
    if (!picked || !inspected) return;
    setError("");
    if (!inspected.compatible) { setError(inspected.reason ?? "此备份与当前版本不兼容，无法恢复"); return; }
    if (inspected.encrypted && !restorePassword) { setError("此备份已加密，请输入备份密码"); return; }
    setBusy("正在解密并校验备份版本、完整性与数据库（只写入暂存目录，不会改动现有数据）…");
    try {
      const result = await api.backupPrepare(picked.file, inspected.encrypted ? restorePassword : undefined);
      preparedRef.current = result.stagingId;
      setPrepared({ stagingId: result.stagingId, summary: result.summary });
      setRestorePassword("");
      onToast("备份校验通过，请确认恢复");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
      void refreshStatus();
    }
  };

  const cancelRestore = async () => {
    setError("");
    const stagingId = prepared?.stagingId;
    preparedRef.current = null;
    setPrepared(null);
    try { await api.backupCancel(stagingId); } catch { /* best effort */ }
    resetRestore();
    void refreshStatus();
  };

  const confirmRestore = async () => {
    if (!prepared) return;
    const summary = prepared.summary;
    const text = [
      "确认用这份备份替换当前数据？",
      "",
      "备份时间：" + formatTime(summary.createdAt) + "，应用版本 " + summary.appVersion + "，来自 " + (summary.platform || "未知平台"),
      "将恢复：" + describeBackupIncludes(summary.includes),
      "",
      "1. 当前数据会先完整保留到数据目录的 restore/previous-*，不会直接删除；",
      "2. 然后换入备份内容并自动重启鲸聊；",
      summary.includes.deviceIdentity
        ? "3. 备份包含设备身份与 TLS 证书，已配对手机通常无需重新扫码。"
        : "3. 备份未包含设备身份与 TLS 证书：恢复后手机会连不上，需要重新扫码配对。",
      summary.includes.apiKeys ? "4. 备份包含 DeepSeek API 密钥。" : "4. 备份不含 API 密钥，恢复后如使用 DeepSeek 翻译需要重新填写密钥。",
      "",
      "恢复期间请勿关闭鲸聊。",
    ].join("\n");
    const ok = await askConfirm(text, "确认恢复");
    if (!ok) return;
    setError("");
    setBusy("正在确认恢复…");
    const startedAt = Date.now();
    try {
      await api.backupConfirm(prepared.stagingId);
      // 已写入 pending：清掉暂存引用，避免卸载时误取消待应用的恢复。
      preparedRef.current = null;
      setPrepared(null);
      setBusy("正在保留当前数据、重启鲸聊并换入备份…");
      const restarted = await window.whale?.backupRestart?.();
      if (!restarted?.ok) {
        setError(restarted?.reason ?? "恢复已暂存，但鲸聊未能自动重启；请手动退出并重新打开鲸聊完成恢复。");
        void refreshStatus();
        return;
      }
      // 重启成功不等于恢复已应用：启动阶段换入失败会回滚并按旧数据启动。这里核对 lastRestore 再报成功。
      const after = await api.backupStatus().catch(() => null);
      if (!after || after.pending || !after.lastRestore || after.lastRestore.appliedAt < startedAt) {
        setError(
          "恢复未生效或未能确认结果：" + (after?.lastError?.message ?? "请查看设置页恢复状态与日志；当前数据未被替换"),
        );
        void refreshStatus();
        return;
      }
      try { sessionStorage.setItem("whale.restoreDone", "1"); } catch { /* ignore */ }
      window.location.reload();
    } catch (cause) {
      setError(errorText(cause));
      void refreshStatus();
    } finally {
      setBusy("");
    }
  };

  /** 待应用的恢复（例如确认后自动重启失败）：手动重启或放弃。 */
  const applyPending = async () => {
    setError("");
    setBusy("正在重启鲸聊并应用恢复…");
    const startedAt = Date.now();
    try {
      const restarted = await window.whale?.backupRestart?.();
      if (restarted?.ok) {
        const after = await api.backupStatus().catch(() => null);
        if (!after || after.pending || !after.lastRestore || after.lastRestore.appliedAt < startedAt) {
          setError(
            "恢复未生效或未能确认结果：" + (after?.lastError?.message ?? "请查看设置页恢复状态与日志；当前数据未被替换"),
          );
          void refreshStatus();
          return;
        }
        try { sessionStorage.setItem("whale.restoreDone", "1"); } catch { /* ignore */ }
        window.location.reload();
        return;
      }
      setError(restarted?.reason ?? "重启失败，请手动退出并重新打开鲸聊完成恢复");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
      void refreshStatus();
    }
  };

  const abandonPending = async () => {
    setError("");
    const ok = await askConfirm("放弃待应用的恢复？当前数据不会被替换，已暂存的备份校验结果会被清除。", "放弃恢复");
    if (!ok) return;
    try {
      await api.backupCancel();
      setPicked(null);
      setInspected(null);
      onToast("已放弃待应用的恢复，当前数据未改动");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      void refreshStatus();
    }
  };

  const disabled = Boolean(busy) || Boolean(status?.pending);

  return (
    <div className="backup-panel">
      <div className="dress-title">完整备份与换电脑迁移</div>
      <div className="hint" style={{ textAlign: "left", marginTop: 2, lineHeight: 1.8 }}>
        一键把<b>数据库</b>（会话、消息、日记、日历、空间、会话人格卡）、<b>媒体文件</b>、<b>设置与全局人格卡</b>打包成一个
        <code>.whalebackup</code> 文件；换电脑后在「设置 → 连接与更新 → 完整备份与换电脑迁移」里选择该文件恢复。
        默认使用密码加密；<b>API 密钥默认不打包</b>，仅加密且明确勾选时才包含 DeepSeek 密钥；未加密备份强制不含任何密钥。
      </div>

      {status?.pending && (
        <div className="backup-notice">
          <div>有一次恢复已通过校验并暂存，等待鲸聊重启后生效（当前数据尚未改动）。</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn primary" disabled={Boolean(busy)} onClick={() => void applyPending()}>立即重启并应用恢复</button>
            <button className="btn" disabled={Boolean(busy)} onClick={() => void abandonPending()}>放弃恢复</button>
          </div>
        </div>
      )}

      {status?.lastRestore && (
        <div className="hint" style={{ textAlign: "left", marginTop: 6, lineHeight: 1.7 }}>
          上次恢复：{formatTime(status.lastRestore.appliedAt)}
          {status.lastRestore.backupCreatedAt ? "（备份创建于 " + formatTime(status.lastRestore.backupCreatedAt) + "）" : ""}
          ，恢复前数据保留在 <code>restore/{status.lastRestore.previousDir}</code>。
          {status.previous.length > 1 ? " 目前共保留 " + status.previous.length + " 份恢复前数据（最近 3 份）。" : ""}
        </div>
      )}
      {status?.lastError && !status.pending && (
        <div className="backup-warn">上次恢复未应用：{status.lastError.message}（现有数据保持不变）</div>
      )}
      {statusError && <div className="backup-warn">读取备份状态失败：{statusError}</div>}

      <div className="row" style={{ marginTop: 10, marginBottom: 4 }}>
        <button
          className={"btn" + (mode === "backup" ? " primary" : "")}
          disabled={disabled}
          onClick={() => { setError(""); setMode(mode === "backup" ? null : "backup"); }}
        >
          一键备份
        </button>
        <button
          className={"btn" + (mode === "restore" ? " primary" : "")}
          disabled={disabled}
          onClick={() => { setError(""); setMode(mode === "restore" ? null : "restore"); }}
        >
          从备份恢复
        </button>
      </div>

      {!desktopAvailable && (
        <div className="hint" style={{ textAlign: "left", marginTop: 4 }}>完整备份/恢复仅在鲸聊桌面客户端中可用（需要选择保存位置与自动重启）。</div>
      )}
      {busy && <div className="backup-busy">{busy}</div>}
      {error && <div className="backup-error">{error}</div>}

      {mode === "backup" && (
        <div className="backup-card">
          <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 8 }}>创建完整备份</div>
          <label className="backup-check">
            <input type="checkbox" checked={encrypt} disabled={disabled} onChange={(event) => { setEncrypt(event.target.checked); if (!event.target.checked) { setIncludeIdentity(false); setIncludeApiKeys(false); } else { setIncludeIdentity(true); } }} />
            <span>使用密码加密（强烈推荐）</span>
          </label>
          {!encrypt && (
            <div className="backup-warn">
              未加密备份不含任何密钥（设备身份、TLS 证书、API 密钥、本机令牌都会被排除）；任何拿到文件的人都能读取你的聊天记录、媒体、日记与日历，且无法防止恶意篡改。
              仅建议在可信的离线介质上临时使用。恢复后手机需要重新扫码配对。
            </div>
          )}
          {encrypt && (
            <>
              <div className="field">
                <label>备份密码（至少 8 个字符）</label>
                <div className="row">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={password}
                    autoComplete="new-password"
                    placeholder="用于加密本次完整备份"
                    disabled={disabled}
                    onChange={(event) => setPassword(event.target.value)}
                    style={{ flex: 1 }}
                  />
                  <button className="btn" type="button" onClick={() => setShowPassword(!showPassword)}>{showPassword ? "隐藏" : "显示"}</button>
                </div>
              </div>
              <div className="field">
                <label>再输一次密码</label>
                <input
                  type={showPassword ? "text" : "password"}
                  value={confirmPassword}
                  autoComplete="new-password"
                  disabled={disabled}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </div>
              <div className="hint" style={{ textAlign: "left", marginBottom: 6 }}>密码不会保存到任何地方；忘记密码将无法恢复这份备份。</div>
              <label className="backup-check">
                <input type="checkbox" checked={includeIdentity} disabled={disabled} onChange={(event) => setIncludeIdentity(event.target.checked)} />
                <span>包含设备身份与 TLS 证书（默认开）</span>
              </label>
              <div className="hint" style={{ textAlign: "left", margin: "0 0 6px 24px" }}>
                包含 identity.key 与 TLS 证书/私钥，换电脑后已配对手机通常无需重新扫码；不勾选则恢复后需要重新配对。
              </div>
              <label className="backup-check">
                <input type="checkbox" checked={includeApiKeys} disabled={disabled} onChange={(event) => setIncludeApiKeys(event.target.checked)} />
                <span>同时包含 DeepSeek 翻译 API 密钥（默认关）</span>
              </label>
              <div className="hint" style={{ textAlign: "left", margin: "0 0 6px 24px" }}>
                默认不打包任何 API 密钥；只有勾选后才会把 translation-deepseek.key 及其接口绑定写入加密备份。
              </div>
            </>
          )}
          <div className="hint" style={{ textAlign: "left", lineHeight: 1.8, marginTop: 8 }}>
            包含：数据库一致性快照、media/ 全部媒体、settings.json（含全局人格卡与设置）、日历缓存。
            不包含：日志、自动备份、临时文件、本机 API 令牌。
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn primary" disabled={disabled} onClick={() => void startBackup()}>{busy ? "处理中…" : "开始备份…"}</button>
            <button className="btn" disabled={disabled} onClick={() => { setError(""); resetBackupForm(); setMode(null); }}>取消</button>
          </div>
        </div>
      )}

      {mode === "restore" && (
        <div className="backup-card">
          <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 8 }}>从完整备份恢复</div>
          <div className="hint" style={{ textAlign: "left", lineHeight: 1.8, marginBottom: 8 }}>
            选择 <code>.whalebackup</code> 文件 → 输入密码（如有）→ 校验版本/完整性/数据库 → 确认恢复。
            校验阶段只写入暂存目录，<b>不会改动现有数据</b>；错误密码、损坏文件或来自更新版本的备份都会被拒绝。
            确认后会先把当前数据保留到 <code>restore/previous-*</code>，再换入并自动重启鲸聊。
          </div>

          {!picked && (
            <button className="btn" disabled={disabled} onClick={() => void pickBackup()}>选择备份文件…</button>
          )}

          {picked && inspected && (
            <>
              <div className="backup-summary">
                <div><span>文件</span><strong>{picked.originalName}</strong></div>
                <div><span>大小</span><strong>{formatBackupBytes(picked.bytes)}</strong></div>
                <div><span>创建时间</span><strong>{formatTime(inspected.createdAt)}</strong></div>
                <div><span>应用版本</span><strong>{inspected.appVersion}</strong>（当前 {status?.appVersion ?? "?"}）</div>
                <div><span>平台</span><strong>{inspected.platform || "未知"}</strong></div>
                <div><span>加密</span><strong>{inspected.encrypted ? "是（密码加密）" : "否（未加密）"}</strong></div>
                <div><span>内容</span><strong>{describeBackupIncludes(inspected.includes)}</strong></div>
              </div>
              {!inspected.compatible && (
                <div className="backup-error">{inspected.reason ?? "此备份与当前版本不兼容，无法恢复。"}</div>
              )}
              {inspected.compatible && restoreCaveats(inspected.includes, inspected.encrypted).filter((line) => !line.includes("API 密钥")).map((line) => (
                <div className="backup-warn" key={line}>{line}</div>
              ))}
              {inspected.compatible && inspected.encrypted && !prepared && (
                <div className="field">
                  <label>备份密码</label>
                  <input
                    type="password"
                    value={restorePassword}
                    autoComplete="off"
                    placeholder="创建这份备份时设置的密码"
                    disabled={disabled}
                    onChange={(event) => setRestorePassword(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") void prepareRestore(); }}
                  />
                </div>
              )}
              {inspected.compatible && !prepared && (
                <div className="row" style={{ marginTop: 8 }}>
                  <button className="btn primary" disabled={disabled} onClick={() => void prepareRestore()}>校验并预览</button>
                  <button className="btn" disabled={disabled} onClick={() => void pickBackup()}>重新选择</button>
                </div>
              )}
            </>
          )}

          {prepared && (
            <div className="backup-preview">
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>校验通过，将恢复以下内容：</div>
              <div className="backup-summary">
                <div><span>备份时间</span><strong>{formatTime(prepared.summary.createdAt)}</strong></div>
                <div><span>应用版本</span><strong>{prepared.summary.appVersion}</strong></div>
                <div><span>加密</span><strong>{prepared.summary.encrypted ? "是" : "否"}</strong></div>
                <div><span>包含</span><strong>{describeBackupIncludes(prepared.summary.includes)}</strong></div>
                {COUNT_LABELS.filter(([key]) => prepared.summary.counts[key] !== undefined).map(([key, label]) => (
                  <div key={key}><span>{label}</span><strong>{prepared.summary.counts[key]}</strong></div>
                ))}
              </div>
              {prepared.summary.warnings.length > 0 && (
                <div className="backup-warn">
                  注意：{prepared.summary.warnings.join("；")}
                </div>
              )}
              {!prepared.summary.includes.deviceIdentity && (
                <div className="backup-warn">此备份不含设备身份与 TLS 证书：恢复后手机需要重新扫码配对。</div>
              )}
              <div className="hint" style={{ textAlign: "left", lineHeight: 1.8, marginTop: 6 }}>
                确认后会先把当前数据完整保留到 <code>restore/previous-*</code>，再换入备份并自动重启鲸聊。
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn primary" disabled={disabled} onClick={() => void confirmRestore()}>{busy ? "处理中…" : "确认恢复…"}</button>
                <button className="btn" disabled={disabled} onClick={() => void cancelRestore()}>取消恢复</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
