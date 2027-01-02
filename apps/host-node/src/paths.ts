import { chmodSync, mkdirSync, appendFileSync, existsSync, lstatSync } from "node:fs";
import { secureWindowsDataDirectory } from "./windows-acl.js";
import { homedir } from "node:os";
import path from "node:path";

/** 数据目录：默认沿用 Flutter 桌面端的老位置，历史消息可以直接看见。 */
export function defaultDataDir(): string {
  const override = process.env.WHALE_DATA_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(homedir(), "AppData", "Roaming");
    return path.join(appData, "WhaleChat");
  }
  if (process.platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "WhaleChat");
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share");
  return path.join(xdg, "WhaleChat");
}

export interface HostPaths {
  root: string;
  dbPath: string;
  mediaDir: string;
  identityPath: string;
  themePath: string;
  settingsPath: string;
  /** DeepSeek 翻译密钥单独存放：不进 settings.json，也不随 /prefs 下发给客户端。 */
  deepseekKeyPath: string;
  tmpDir: string;
  logPath: string;
}

export function resolvePaths(root = defaultDataDir()): HostPaths {
  const dir = path.resolve(root);
  const paths: HostPaths = {
    root: dir,
    dbPath: path.join(dir, "whalechat.db"),
    mediaDir: path.join(dir, "media"),
    identityPath: path.join(dir, "identity.key"),
    themePath: path.join(dir, "theme.json"),
    settingsPath: path.join(dir, "settings.json"),
    deepseekKeyPath: path.join(dir, "translation-deepseek.key"),
    tmpDir: path.join(dir, "tmp"),
    logPath: path.join(dir, "logs", "host.log"),
  };
  // Chat history, pairing credentials, media and private keys are local user data.
  // Keep the WhaleChat data tree private on POSIX even when the user's umask is permissive.
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    const rootInfo = lstatSync(paths.root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new Error("WhaleChat data directory must be a real directory, not a Windows reparse point");
    }
  }
  mkdirSync(paths.mediaDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.tmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(paths.logPath), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    for (const directory of [paths.root, paths.mediaDir, paths.tmpDir, path.dirname(paths.logPath)]) {
      chmodSync(directory, 0o700);
    }
  } else {
    // WHALE_DATA_DIR may point outside the default per-user AppData tree.
    // Never write tokens, pairing keys or TLS private keys until its full tree is private.
    secureWindowsDataDirectory(paths.root);
  }
  return paths;
}

/** Scrub credentials and control characters before writing or forwarding local logs. */
export function sanitizeLogMessage(message: string): string {
  return String(message)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/(["']?(?:authorization|x-whale-token)["']?\s*[:=]\s*)(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1[REDACTED]")
    .replace(/(["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1[REDACTED]")
    .replace(/([?&](?:x-whale-token|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]")
    .replace(/(https?:\/\/)[^:/\s@]+:[^@/\s]+@/gi, "$1[REDACTED]@")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s{2,}/g, " ")
    .slice(0, 4096);
}

/** 追加一行日志，失败不影响主流程。 */
export function log(paths: HostPaths, message: string): void {
  const safeMessage = sanitizeLogMessage(message);
  const line = `[${new Date().toISOString()}] ${safeMessage}\n`;
  try {
    appendFileSync(paths.logPath, line, "utf8");
  } catch {
    // 日志目录不可写就算了
  }
  if (process.env.WHALE_LOG_STDERR === "1") process.stderr.write(line);
}

export function fileExists(file: string): boolean {
  return existsSync(file);
}
