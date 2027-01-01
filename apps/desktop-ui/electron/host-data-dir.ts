import path from "node:path";

/** Keep Electron's token lookup aligned with Host's defaultDataDir on every platform. */
export function resolveHostDataDir(
  platform: NodeJS.Platform | string,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const override = env.WHALE_DATA_DIR;
  if (override && override.trim()) return path.resolve(override.trim());

  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "WhaleChat");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "WhaleChat");
  }
  const xdg = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdg, "WhaleChat");
}
