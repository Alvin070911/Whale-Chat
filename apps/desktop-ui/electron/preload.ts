const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("whale", {
  info: () => ipcRenderer.invoke("app:info"),
  apiToken: () => ipcRenderer.invoke("api:token") as Promise<string>,
  openFiles: () => ipcRenderer.invoke("file:open"),
  readFile: (filePath: string) => ipcRenderer.invoke("file:read", filePath),
  readMedia: (mediaId: string) => ipcRenderer.invoke("media:read", mediaId) as Promise<Uint8Array>,
  saveFile: (payload: { name: string; data: Uint8Array; filters?: { name: string; extensions: string[] }[] }) => ipcRenderer.invoke("file:save", payload),
  // 完整备份/恢复：保存/选择 .whalebackup，以及恢复确认后的 host 重启
  backupSave: (payload: { file: string; name: string }) =>
    ipcRenderer.invoke("backup:save", payload) as Promise<{ ok: boolean; path?: string; bytes?: number; canceled?: boolean; reason?: string }>,
  backupPick: () =>
    ipcRenderer.invoke("backup:pick") as Promise<{ ok: boolean; file?: string; originalName?: string; bytes?: number; canceled?: boolean; reason?: string }>,
  backupRestart: () => ipcRenderer.invoke("backup:restart") as Promise<{ ok: boolean; reason?: string }>,
  openFirewall: () => ipcRenderer.invoke("net:openFirewall") as Promise<{ ok: boolean; elevated?: boolean; reason?: string }>,
  openExternal: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
  ffmpegStatus: () => ipcRenderer.invoke("video:ffmpeg") as Promise<{ installed: boolean; path: string }>,
  compressVideo: (payload: { path: string; maxHeight?: number; crf?: number }) =>
    ipcRenderer.invoke("video:compress", payload) as Promise<{ ok: boolean; path?: string; reason?: string }>,
  onVideoProgress: (handler: (payload: { jobId?: string; timeMs?: number }) => void) => {
    const listener = (_event: unknown, payload: { jobId?: string; timeMs?: number }) => handler(payload);
    ipcRenderer.on("video:progress", listener);
    return () => ipcRenderer.removeListener("video:progress", listener);
  },
  reveal: (target: string) => ipcRenderer.invoke("shell:showItem", target),
  quit: () => ipcRenderer.invoke("app:quit"),
  setLoginItem: (enabled: boolean) => ipcRenderer.invoke("app:loginItem", enabled),
  loginItemState: () => ipcRenderer.invoke("app:loginItemState"),
  checkUpdate: (feedUrl: string) => ipcRenderer.invoke("update:check", feedUrl),
  dshPlugin: (action: "status" | "install" | "remove") => ipcRenderer.invoke("dsh:plugin", action),
  notify: (payload: { title: string; body: string; chatId: string }) => ipcRenderer.invoke("notify:show", payload),
  onNotifyOpen: (handler: (chatId: string) => void) => {
    const listener = (_event: unknown, chatId: string) => handler(chatId);
    ipcRenderer.on("notify:open", listener);
    return () => ipcRenderer.removeListener("notify:open", listener);
  },
  // 日历提醒：叫出窗口 / 发静音系统通知 / 点击通知后定位到日历日期
  reminderPopup: (payload: { title?: string; body?: string }) => ipcRenderer.invoke("reminder:popup", payload),
  reminderNotify: (payload: { title: string; body: string; date?: string }) =>
    ipcRenderer.invoke("reminder:notify", payload) as Promise<boolean>,
  onReminderOpen: (handler: (payload: { title?: string; body?: string; date?: string }) => void) => {
    const listener = (_event: unknown, payload: { title?: string; body?: string; date?: string }) => handler(payload);
    ipcRenderer.on("reminder:open", listener);
    return () => ipcRenderer.removeListener("reminder:open", listener);
  },
  onTrayMuted: (handler: (muted: boolean) => void) => {
    const listener = (_event: unknown, muted: boolean) => handler(muted);
    ipcRenderer.on("tray:muted", listener);
    return () => ipcRenderer.removeListener("tray:muted", listener);
  },
  winMinimize: () => ipcRenderer.invoke("win:minimize"),
  winToggleMaximize: () => ipcRenderer.invoke("win:toggleMaximize"),
  winClose: () => ipcRenderer.invoke("win:close"),
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  onHostState: (handler: (payload: { running: boolean; code?: number }) => void) => {
    const listener = (_event: unknown, payload: { running: boolean; code?: number }) => handler(payload);
    ipcRenderer.on("host:state", listener);
    return () => ipcRenderer.removeListener("host:state", listener);
  },
});
