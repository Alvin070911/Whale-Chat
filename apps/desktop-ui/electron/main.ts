import { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, shell } from "electron";
import { spawn, ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { homedir } from "node:os";
import { resolveHostDataDir } from "./host-data-dir.js";
import { readMediaFile } from "./media-read.js";
import { fileURLToPath } from "node:url";
import {
  isOfficialReleaseFeedUrl,
  isTrustedGitHubAssetResponseUrl,
  normalizeSignerThumbprint,
  validateUpdateManifest,
} from "./update-security.js";

declare const __dirname: string;
declare const __WHALECHAT_EXPECTED_SIGNER_THUMBPRINT__: string;

const EXPECTED_WINDOWS_SIGNER_THUMBPRINT = normalizeSignerThumbprint(
  __WHALECHAT_EXPECTED_SIGNER_THUMBPRINT__,
);

app.setName("WhaleChat");
// 注意：不要再加 --mute-audio 或 setAudioMuted(true)。
// 语音消息要靠渲染进程出声，整窗静音会把语音一起闷掉；
// 「噔噔」提示音的来源是系统通知，已经在 notify:show 里彻底不发了。

const API_PORT = Number(process.env.WHALE_API_PORT ?? 47802);
const apiBase = "http://127.0.0.1:" + API_PORT;
const hostDataDirectory = resolveHostDataDir(process.platform, process.env, homedir());
const isDev = process.env.WHALE_DEV === "1";

function readHostApiToken(): string {
  try {
    return readFileSync(path.join(hostDataDirectory, "api-token"), "utf8").trim();
  } catch {
    return "";
  }
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let hostProcess: ChildProcess | null = null;
let quitting = false;
let hostReady = false;
/** 主动重启 host（恢复备份完成后）期间不要触发自动重启或误清句柄。 */
let hostRestarting = false;

function appRoot(): string {
  return path.join(__dirname, "..");
}

function iconPath(): string {
  const candidates = [
    path.join(process.resourcesPath, "tray.ico"),
    path.join(appRoot(), "assets", "tray.ico"),
    path.join(appRoot(), "..", "desktop", "assets", "tray.ico"),
  ];
  return candidates.find((item) => existsSync(item)) ?? "";
}

function hostEntry(): string {
  const candidates = [
    path.join(process.resourcesPath, "host.mjs"),
    path.join(appRoot(), "resources", "host.mjs"),
    path.join(appRoot(), "..", "host-node", "dist", "bin.js"),
  ];
  return candidates.find((item) => existsSync(item)) ?? candidates[0]!;
}

function startHost(): void {
  if (hostProcess) return;
  const entry = hostEntry();
  const logDir = path.join(app.getPath("userData"), "logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "electron-host.log");
  // NODE_USE_SYSTEM_CA：让主机的 Node fetch 也用系统证书库（Windows 代理/杀软根证书环境才能连外网，
  // 例如日历节假日自动更新）；旧版 Node 不认这个变量时会被忽略，不影响启动。
  // WHALECHAT_VERSION：完整备份包记录的应用版本，用于恢复时拒绝“来自更新版本”的备份。
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NODE_USE_SYSTEM_CA: "1",
    WHALECHAT_VERSION: app.getVersion(),
  };
  try {
    const child = spawn(process.execPath, [entry], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    hostProcess = child;
    const record = (chunk: Buffer): void => {
      try {
        writeFileSync(logFile, chunk.toString(), { flag: "a" });
      } catch {
        // 日志写不进去不影响运行
      }
    };
    child.stdout?.on("data", record);
    child.stderr?.on("data", record);
    child.on("exit", (code) => {
      // 只处理当前子进程的退出；主动重启时由 restartHost 负责启动新进程，
      // 不能让旧进程的延迟回调清掉新句柄或重复拉起 host。
      if (hostProcess !== child) return;
      hostProcess = null;
      hostReady = false;
      win?.webContents.send("host:state", { running: false, code });
      if (!quitting && !hostRestarting) {
        setTimeout(() => {
          if (!quitting && !hostRestarting) startHost();
        }, 1500);
      }
    });
  } catch (error) {
    writeFileSync(logFile, "主机启动失败: " + String(error) + "\n", { flag: "a" });
  }
}

function stopHost(): void {
  const child = hostProcess;
  if (hostProcess) hostProcess = null;
  try {
    child?.kill();
  } catch {
    // 已退出
  }
}

/** 主动重启 host（恢复备份确认后调用）：等旧进程真正退出再启动，避免 Windows 文件锁与重复进程。 */
async function restartHost(): Promise<boolean> {
  if (hostRestarting) return false;
  hostRestarting = true;
  try {
    const child = hostProcess;
    if (child && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
          finish();
        }, 8000);
        timer.unref?.();
        child.once("exit", finish);
        try { child.kill(); } catch { finish(); }
      });
    }
    if (hostProcess === child) hostProcess = null;
    hostReady = false;
    hostRestarting = false;
    startHost();
    const ok = await waitForHost(30000);
    win?.webContents.send("host:state", { running: ok });
    return ok;
  } catch {
    return false;
  } finally {
    hostRestarting = false;
  }
}

function healthCheck(): Promise<boolean> {
  return new Promise((resolve) => {
    const token = readHostApiToken();
    if (!token) {
      resolve(false);
      return;
    }
    const request = http.get(apiBase + "/health", {
      headers: { "x-whale-token": token },
      timeout: 1000,
    }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
  });
}

async function waitForHost(timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthCheck()) {
      hostReady = true;
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

function windowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function readWindowState(): WindowState | null {
  try {
    const raw = readFileSync(windowStatePath(), "utf8");
    const parsed = JSON.parse(raw) as WindowState;
    if (typeof parsed.width !== "number" || typeof parsed.height !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeWindowState(state: WindowState): void {
  try {
    mkdirSync(path.dirname(windowStatePath()), { recursive: true });
    writeFileSync(windowStatePath(), JSON.stringify(state), "utf8");
  } catch {
    // 记不住就算了
  }
}

function createWindow(): void {
  const icon = iconPath();
  const saved = readWindowState();
  win = new BrowserWindow({
    width: saved?.width ?? 1200,
    height: saved?.height ?? 760,
    x: saved?.x,
    y: saved?.y,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: "#0a1020",
    title: "鲸聊 WhaleChat",
    icon: icon || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 语音要点一下才播，不能自动出声
      autoplayPolicy: "user-gesture-required",
    },
  });

  if (isDev) {
    win.loadURL("http://localhost:5174").catch(() => undefined);
  } else {
    // 截图辅助：userData 下放 shot.txt，启动时读一次并删掉
    let shot = process.env.WHALE_SHOT;
    try {
      const shotFile = path.join(app.getPath("userData"), "shot.txt");
      if (!shot && existsSync(shotFile)) {
        shot = readFileSync(shotFile, "utf8").trim() || undefined;
        rmSync(shotFile, { force: true });
      }
    } catch {
      // 读不到就算了
    }
    win
      .loadFile(
        path.join(appRoot(), "dist", "index.html"),
        shot ? { query: { shot } } : undefined,
      )
      .catch(() => undefined);
  }

  win.once("ready-to-show", () => win?.show());
  const persist = () => {
    const bounds = win?.getNormalBounds();
    if (bounds) writeWindowState(bounds);
  };
  win.on("resize", persist);
  win.on("move", persist);
  win.on("maximize", persist);
  win.on("unmaximize", persist);
  win.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    win?.hide();
  });
  win.on("closed", () => {
    win = null;
  });
  // Renderer navigation must stay inside the app. External destinations are
  // opened only through an explicit, narrow protocol allowlist.
  const isAppUrl = (value: string): boolean => {
    try {
      const parsed = new URL(value);
      if (isDev) return parsed.protocol === "http:" && parsed.hostname === "localhost" && parsed.port === "5174";
      return parsed.protocol === "file:" && path.resolve(fileURLToPath(parsed)) === path.resolve(path.join(appRoot(), "dist", "index.html"));
    } catch {
      return false;
    }
  };
  const openApprovedExternalUrl = (value: string): void => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:" && parsed.protocol !== "mailto:") return;
      if (parsed.username || parsed.password) return;
      void shell.openExternal(parsed.toString()).catch(() => undefined);
    } catch {
      // Invalid or non-standard URLs are intentionally ignored.
    }
  };
  win.webContents.on("will-navigate", (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openApprovedExternalUrl(url);
    return { action: "deny" };
  });
}

/** 把主窗口叫到前台：最小化恢复、托盘隐藏时显示、聚焦（日历提醒用）。 */
function showMainWindow(): boolean {
  if (!win || win.isDestroyed()) return false;
  try {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return true;
  } catch {
    return false;
  }
}

let trayMuted = false;

function rebuildTray(): void {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开主界面", click: () => { win?.show(); win?.focus(); } },
      { type: "separator" },
      {
        label: "消息免打扰",
        type: "checkbox",
        checked: trayMuted,
        click: () => {
          trayMuted = !trayMuted;
          win?.webContents.send("tray:muted", trayMuted);
          rebuildTray();
        },
      },
      { type: "separator" },
      { label: "退出", click: () => quitApp() },
    ]),
  );
}

function buildTray(): void {
  const icon = iconPath();
  if (!icon) return;
  tray = new Tray(nativeImage.createFromPath(icon));
  tray.setToolTip("鲸聊 WhaleChat");
  tray.on("click", () => {
    if (win?.isVisible()) win.hide();
    else {
      win?.show();
      win?.focus();
    }
  });
  rebuildTray();
  tray.on("double-click", () => {
    win?.show();
    win?.focus();
  });
}

function quitApp(): void {
  quitting = true;
  stopHost();
  app.quit();
}

/** Host 数据目录下的 tmp；完整备份/恢复的临时文件只在这里流转（Linux 上 Electron userData 与 host 数据目录不同）。 */
function hostTmpDirectory(): string {
  return path.join(hostDataDirectory, "tmp");
}

function sanitizeBackupFileName(raw: unknown): string {
  const base = typeof raw === "string" ? path.basename(raw) : "";
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim().slice(0, 80);
  if (!cleaned) return "鲸聊备份-" + new Date().toISOString().slice(0, 10) + ".whalebackup";
  return /\.whalebackup$/i.test(cleaned) ? cleaned : cleaned + ".whalebackup";
}

function registerIpc(): void {
  ipcMain.handle("api:token", () => readHostApiToken());

  ipcMain.handle("app:info", () => ({
    apiBase,
    version: app.getVersion(),
    platform: process.platform,
    dataDir: app.getPath("userData"),
    dev: isDev,
  }));

  ipcMain.handle("app:quit", () => {
    quitting = true;
    stopHost();
    app.quit();
  });

  ipcMain.handle("file:open", async () => {
    if (!win) return [];
    const result = await dialog.showOpenDialog(win, {
      title: "选择要发送的文件",
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled) return [];
    return result.filePaths.map((file) => {
      const bytes = readFileSync(file);
      return { name: path.basename(file), path: file, size: bytes.length, data: bytes };
    });
  });

  ipcMain.handle("file:read", (_event, filePath: string) => readFileSync(filePath));

  // 聊天记录导出：读取本机媒体库里的原图/表情包字节，避免渲染进程对无 CORS 的 /media 发起跨源 fetch。
  ipcMain.handle("media:read", (_event, mediaId: unknown) =>
    readMediaFile(path.join(hostDataDirectory, "media"), mediaId),
  );

  ipcMain.handle("file:save", async (_event, payload: { name: string; data: Uint8Array; filters?: { name: string; extensions: string[] }[] }) => {
    if (!win) return false;
    const filters = Array.isArray(payload.filters)
      ? payload.filters
          .filter((item) => item && typeof item.name === "string" && Array.isArray(item.extensions))
          .map((item) => ({
            name: item.name,
            extensions: item.extensions
              .filter((ext): ext is string => typeof ext === "string")
              .map((ext) => ext.replace(/^\./, ""))
              .filter(Boolean),
          }))
          .filter((item) => item.extensions.length > 0)
          .slice(0, 6)
      : [];
    const result = await dialog.showSaveDialog(win, {
      title: "保存文件",
      defaultPath: path.join(app.getPath("downloads"), payload.name),
      ...(filters.length ? { filters } : {}),
    });
    if (result.canceled || !result.filePath) return false;
    writeFileSync(result.filePath, Buffer.from(payload.data));
    shell.showItemInFolder(result.filePath);
    return true;
  });


/* ---------------- 视频压缩（ffmpeg） ----------------
 * 大视频发送前先压缩，用户也可以选原图。
 * ffmpeg 是可选的加速路径：装了就用它（快、画质好），没装就用浏览器内置编码。
 */
function ffmpegBinDir(): string {
  return path.join(app.getPath("userData"), "bin");
}

function findFfmpeg(): string | null {
  const env = process.env.WHALE_FFMPEG;
  if (env && existsSync(env)) return env;
  const local = path.join(ffmpegBinDir(), "ffmpeg.exe");
  if (existsSync(local)) return local;
  try {
    const out = execFileSync("where", ["ffmpeg"], { encoding: "utf8" }) as string;
    const first = out.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  } catch {
    // 没装就算了
  }
  return null;
}

function sendProgress(channel: string, payload: Record<string, unknown>): void {
  win?.webContents.send(channel, payload);
}

/** 压缩视频：1080p 以内、H.264 CRF 28、AAC 96k。 */
async function compressVideo(
  input: string,
  options: { maxHeight?: number; crf?: number; jobId?: string } = {},
): Promise<{ ok: boolean; path?: string; reason?: string }> {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) return { ok: false, reason: "NO_FFMPEG" };
  if (!existsSync(input)) return { ok: false, reason: "源文件不存在" };
  const maxHeight = options.maxHeight ?? 1080;
  const crf = options.crf ?? 28;
  const output = path.join(app.getPath("temp"), "whale-compress-" + Date.now() + ".mp4");
  const args = [
    "-hide_banner",
    "-y",
    "-i", input,
    "-vf", "scale=-2:'min(" + maxHeight + ",ih)'",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", String(crf),
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "96k",
    "-movflags", "+faststart",
    "-progress", "pipe:1",
    "-nostats",
    output,
  ];
  return await new Promise((resolve) => {
    const child = spawn(ffmpeg, args, { windowsHide: true });
    let tail = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const match = /out_time_ms=(\d+)/.exec(text);
      if (match) sendProgress("video:progress", { jobId: options.jobId, timeMs: Number(match[1]) / 1000 });
    });
    child.stderr.on("data", (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-1500);
    });
    child.on("error", (error) => resolve({ ok: false, reason: error.message }));
    child.on("close", (code) => {
      if (code === 0 && existsSync(output)) resolve({ ok: true, path: output });
      else resolve({ ok: false, reason: tail || "ffmpeg 退出码 " + code });
    });
  });
}

ipcMain.handle("video:ffmpeg", () => {
  const found = findFfmpeg();
  return { installed: !!found, path: found ?? "" };
});

ipcMain.handle("video:compress", (_event, payload: { path: string; maxHeight?: number; crf?: number }) =>
  compressVideo(payload.path, { maxHeight: payload.maxHeight, crf: payload.crf }),
);

  ipcMain.handle("shell:openExternal", (_event, value: unknown) => {
    if (typeof value !== "string" || value.length > 4096) return false;
    try {
      const parsed = new URL(value);
      if ((parsed.protocol !== "https:" && parsed.protocol !== "mailto:") ||
          parsed.username || parsed.password) return false;
      return shell.openExternal(parsed.toString());
    } catch {
      return false;
    }
  });

  ipcMain.handle("app:loginItem", (_event, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath });
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle("app:loginItemState", () => app.getLoginItemSettings().openAtLogin);

  // 简单的自动更新：读一个 latest.json，比对版本，下安装包、验 sha256、静默装
  // 装/卸 DSH 插件：把插件拷进 DSH 的 desktop profile 并登记
  ipcMain.handle("dsh:plugin", async (_event, action: "status" | "install" | "remove") => {
    const script = [
      path.join(process.resourcesPath, "plugins", "dsh-whale-chat-plugin", "install.mjs"),
      path.join(appRoot(), "plugins", "dsh-whale-chat-plugin", "install.mjs"),
      path.join(appRoot(), "..", "..", "plugins", "dsh-whale-chat-plugin", "install.mjs"),
    ].find((item) => existsSync(item));
    if (!script) return { ok: false, reason: "找不到插件安装脚本" };
    const flag = action === "install" ? null : action === "remove" ? "--remove" : "--status";
    const args = [script].filter(Boolean);
    if (flag) args.push(flag);
    try {
      const output = execFileSync(process.execPath, args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
      });
      if (action === "status") {
        return { ok: true, status: JSON.parse(output) };
      }
      return { ok: true, output: output.trim() };
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
  });

  // 自绘标题栏的窗口按钮
  ipcMain.handle("win:minimize", () => win?.minimize());
  ipcMain.handle("win:toggleMaximize", () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle("win:close", () => win?.close());

  // 修复手机连不上：删掉以前加歪的拦截规则，再把 47800-47802 对所有网络类型放行。
  // 之前只放行了 private/domain，而且用户机器上还可能留着「公用网络 → 阻止」的规则
  // （Windows 上阻止规则优先于允许规则），所以电脑 Wi-Fi 被识别成「公用」时手机必连不上。
  ipcMain.handle("net:openFirewall", async () => {
    const runPowerShell = (command: string) =>
      new Promise<string>((resolve) => {
        execFile("powershell", ["-NoProfile", "-Command", command], { windowsHide: true }, (_error, stdout) => {
          resolve(String(stdout ?? ""));
        });
      });
    // 先看一眼现状：规则已经正确就别再弹 UAC 了
    const checkScript =
      "$block = @(Get-NetFirewallRule -DisplayName 'whalechat.exe' -ErrorAction SilentlyContinue | Where-Object { $_.Action -eq 'Block' }); " +
      "$lan = @(Get-NetFirewallRule -DisplayName 'WhaleChat LAN' -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' }); " +
      "if ($block.Count -eq 0 -and $lan.Count -gt 0) { 'FIREWALL_OK' } else { 'FIREWALL_NEED_FIX' }";
    const current = await runPowerShell(checkScript);
    if (current.includes("FIREWALL_OK")) return { ok: true, elevated: false, reason: "already" };

    const temp = app.getPath("temp");
    const scriptPath = path.join(temp, "whale-fix-firewall.ps1");
    const resultPath = path.join(temp, "whale-fix-firewall-result.txt");
    const readResult = (): { ok: boolean; reason?: string } | null => {
      try {
        const text = readFileSync(resultPath, "utf8").trim();
        if (text.startsWith("FIREWALL_OK")) return { ok: true };
        if (text.startsWith("FIREWALL_FAILED")) {
          return { ok: false, reason: text.replace("FIREWALL_FAILED", "").replace(/^:\s*/, "") || "写入规则失败" };
        }
      } catch {
        // 还没有结果文件
      }
      return null;
    };
    try {
      rmSync(resultPath, { force: true });
    } catch {
      // 删不掉就算了
    }
    const quote = (value: string) => value.replace(/'/g, "''");
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$out = '" + quote(resultPath) + "'",
      "'FIREWALL_FAILED' | Out-File -FilePath $out -Encoding utf8",
      "try {",
      "  Get-NetFirewallRule -DisplayName 'WhaleChat LAN*' | Remove-NetFirewallRule",
      "  Get-NetFirewallRule -DisplayName 'whalechat.exe' | Remove-NetFirewallRule",
      "  New-NetFirewallRule -DisplayName 'WhaleChat LAN' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47800-47802 -Profile Any -ErrorAction Stop | Out-Null",
      "  New-NetFirewallRule -DisplayName 'WhaleChat LAN Program' -Direction Inbound -Action Allow -Program '" + quote(app.getPath("exe")) + "' -Profile Any -ErrorAction Stop | Out-Null",
      "  'FIREWALL_OK' | Out-File -FilePath $out -Encoding utf8",
      "} catch {",
      "  ('FIREWALL_FAILED: ' + $_.Exception.Message) | Out-File -FilePath $out -Encoding utf8",
      "}",
      "",
    ].join("\n");
    writeFileSync(scriptPath, script, "utf8");
    const runOnce = () =>
      new Promise<void>((resolve) => {
        execFile("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath], { windowsHide: true }, () => resolve());
      });
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    await runOnce();
    const direct = readResult();
    if (direct?.ok) return { ok: true, elevated: false };

    // 没权限：先清掉这次失败的结果，弹一次 UAC，管理员那边跑完会往结果文件里写 FIREWALL_OK
    try {
      rmSync(resultPath, { force: true });
    } catch {
      // 删不掉就靠时间戳区分
    }
    try {
      execFile(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','\"" + scriptPath + "\"'",
        ],
        { windowsHide: true },
        () => undefined,
      );
    } catch (error) {
      return { ok: false, elevated: true, reason: error instanceof Error ? error.message : String(error) };
    }
    for (let index = 0; index < 120; index += 1) {
      await sleep(500);
      const result = readResult();
      if (result?.ok) return { ok: true, elevated: true };
      if (result && !result.ok && result.reason && !result.reason.startsWith("写入规则失败")) {
        // 管理员那边明确失败了，不用再等
        if (result.reason.includes("拒绝") || result.reason.includes("denied")) return { ok: false, elevated: true, reason: result.reason };
      }
    }
    return { ok: false, elevated: true, reason: "等了 60 秒还没确认管理员权限（可能点了「否」）" };
  });

  // 新消息提醒：什么都不弹。Windows 的系统通知自带「噔噔」提示音，闪任务栏也可能被系统
  // 关联提示音，索性全部去掉——未读角标和托盘图标已经能看出来。
  // 注意：普通消息的 notify:show 保持 no-op，不要和下面的日历提醒混在一起。
  ipcMain.handle("notify:show", () => true);

  // 日历提醒：到点把窗口叫出来（窗口在托盘或最小化时也要弹出来）；应用内弹窗由渲染进程显示。
  ipcMain.handle("reminder:popup", (_event, _payload: { title?: string; body?: string } = {}) => {
    return showMainWindow();
  });

  // 日历提醒：发一条 Windows 静音系统通知（silent:true，不响、不动 setAudioMuted）。
  // 点击通知 → 显示/聚焦窗口，并通知渲染进程切到日历/提醒那天。错过的提醒由渲染进程决定不调用。
  ipcMain.handle(
    "reminder:notify",
    (_event, payload: { title?: string; body?: string; date?: string } = {}) => {
      try {
        if (!Notification.isSupported()) return false;
        const title = String(payload?.title ?? "鲸聊提醒");
        const body = String(payload?.body ?? "");
        const date = typeof payload?.date === "string" ? payload.date : undefined;
        const notice = new Notification({
          title,
          body,
          silent: true,
          icon: iconPath() || undefined,
        });
        notice.on("click", () => {
          if (showMainWindow()) win?.webContents.send("reminder:open", { title, body, date });
        });
        notice.show();
        return true;
      } catch {
        return false;
      }
    },
  );

  ipcMain.handle("update:check", async (_event, feedUrl: string) => {
    try {
      if (!isOfficialReleaseFeedUrl(feedUrl)) {
        return { ok: false, reason: "更新源必须使用 Whale-Chat 官方 GitHub Releases 地址" };
      }
      const response = await fetch(feedUrl, { cache: "no-store" });
      if (!response.ok) return { ok: false, reason: "拉取失败 " + response.status };
      if (!isTrustedGitHubAssetResponseUrl(response.url || feedUrl)) {
        return { ok: false, reason: "更新清单响应被重定向到非可信地址" };
      }
      const validation = validateUpdateManifest(
        await response.json(),
        EXPECTED_WINDOWS_SIGNER_THUMBPRINT,
      );
      if (!validation.ok) return { ok: false, reason: validation.reason };
      const info = validation.manifest;
      const current = app.getVersion();
      if (compareVersion(info.version, current) <= 0) {
        return { ok: true, upToDate: true, version: current };
      }
      const download = await fetch(info.url, { cache: "no-store" });
      if (!download.ok) return { ok: false, reason: "下载失败 " + download.status };
      if (!isTrustedGitHubAssetResponseUrl(download.url || info.url)) {
        return { ok: false, reason: "安装包下载被重定向到非可信地址" };
      }
      const buffer = Buffer.from(await download.arrayBuffer());
      if (buffer.byteLength === 0 || buffer.byteLength > 512 * 1024 * 1024) {
        return { ok: false, reason: "安装包大小无效" };
      }
      const actual = createHash("sha256").update(buffer).digest("hex");
      if (actual.toLowerCase() !== info.sha256.toLowerCase()) {
        return { ok: false, reason: "安装包 SHA-256 校验失败" };
      }

      const target = path.join(app.getPath("temp"), "WhaleChatSetup-" + info.version + ".exe");
      writeFileSync(target, buffer);
      // 有内置指纹的正式构建必须验证 Authenticode；未签名构建在清单无签名时只依赖
      // 官方 GitHub 源 + SHA-256，若清单提供发布者指纹则按该指纹验证 Authenticode。
      const expectedPublisher = EXPECTED_WINDOWS_SIGNER_THUMBPRINT || info.signerThumbprint;
      if (expectedPublisher) {
        try {
          if (process.platform !== "win32") throw new Error("Authenticode verification is available only on Windows");
          const escapedPath = target.replace(/'/g, "''");
          const expectedThumbprint = expectedPublisher;
          const command =
            "$signature = Get-AuthenticodeSignature -LiteralPath '" + escapedPath + "'; " +
            "if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or " +
            "$signature.SignerCertificate.Thumbprint.ToUpperInvariant() -ne '" + expectedThumbprint + "') { exit 1 }; exit 0";
          execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
            encoding: "utf8",
            timeout: 20000,
            windowsHide: true,
            stdio: "pipe",
          });
        } catch {
          rmSync(target, { force: true });
          return { ok: false, reason: "安装包 Authenticode 签名或发布者证书验证失败" };
        }
      }
      quitting = true;
      spawn(target, ["/SILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], { detached: true, stdio: "ignore" }).unref();
      setTimeout(() => quitApp(), 800);
      return { ok: true, updated: true, version: info.version };
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
  });

  // ---- 完整备份 / 恢复：只在本机 UI 与 host 的 tmp 之间中转文件，路径不接受渲染进程任意指定。 ----
  ipcMain.handle("backup:save", async (_event, payload: unknown) => {
    if (!win) return { ok: false, reason: "窗口不可用" };
    const data = (payload && typeof payload === "object" ? payload : {}) as { file?: unknown; name?: unknown };
    if (typeof data.file !== "string" || !/^(?:backup|restore)-[a-z0-9-]+\.whalebackup$/.test(data.file)) {
      return { ok: false, reason: "备份文件无效" };
    }
    const source = path.join(hostTmpDirectory(), data.file);
    try {
      const info = statSync(source);
      if (!info.isFile() || info.size <= 0) return { ok: false, reason: "备份文件尚未生成完成" };
    } catch {
      return { ok: false, reason: "找不到刚生成的备份文件，请重试" };
    }
    const result = await dialog.showSaveDialog(win, {
      title: "保存完整备份",
      defaultPath: path.join(app.getPath("documents"), sanitizeBackupFileName(data.name)),
      filters: [{ name: "鲸聊完整备份", extensions: ["whalebackup"] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    let target = result.filePath;
    if (!/\.whalebackup$/i.test(target)) target += ".whalebackup";
    try {
      copyFileSync(source, target);
      return { ok: true, path: target, bytes: statSync(target).size };
    } catch (error) {
      return { ok: false, reason: "保存备份失败：" + (error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle("backup:pick", async () => {
    if (!win) return { ok: false, reason: "窗口不可用" };
    const result = await dialog.showOpenDialog(win, {
      title: "选择鲸聊备份文件",
      properties: ["openFile"],
      filters: [{ name: "鲸聊完整备份", extensions: ["whalebackup"] }],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    const source = result.filePaths[0];
    try {
      const info = statSync(source);
      if (!info.isFile()) return { ok: false, reason: "请选择备份文件" };
      if (info.size <= 0) return { ok: false, reason: "备份文件是空的" };
      if (info.size > 100 * 1024 * 1024 * 1024) return { ok: false, reason: "备份文件过大" };
      const tempDir = hostTmpDirectory();
      mkdirSync(tempDir, { recursive: true });
      // 清掉上一次未使用的恢复输入副本，避免临时目录堆积。
      try {
        for (const name of readdirSync(tempDir)) {
          if (/^restore-[a-z0-9-]+\.whalebackup$/.test(name)) rmSync(path.join(tempDir, name), { force: true });
        }
      } catch { /* best effort */ }
      const file = "restore-" + randomBytes(8).toString("hex") + ".whalebackup";
      copyFileSync(source, path.join(tempDir, file));
      return { ok: true, file, originalName: path.basename(source), bytes: info.size };
    } catch (error) {
      return { ok: false, reason: "读取备份文件失败：" + (error instanceof Error ? error.message : String(error)) };
    }
  });

  ipcMain.handle("backup:restart", async () => {
    const ok = await restartHost();
    return ok ? { ok: true } : { ok: false, reason: "主机重启后未就绪，请手动重启鲸聊完成恢复" };
  });

  ipcMain.handle("shell:showItem", (_event, target: string) => shell.showItemInFolder(target));
}

function compareVersion(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId("com.whalechat.desktop");
    registerIpc();
    startHost();
    await waitForHost();
    createWindow();
    buildTray();
    app.on("activate", () => {
      if (win) win.show();
      else createWindow();
    });
  });

  app.on("before-quit", () => {
    quitting = true;
    stopHost();
  });

  app.on("window-all-closed", () => {
    // 常驻托盘，不退出
  });
}
