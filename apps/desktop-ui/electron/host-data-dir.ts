import path from "node:path";

/** Keep Electron's token lookup aligned with Host's defaultDataDir on every platform. */
export function resolveHostDataDir(
  platform: NodeJS.Platform | string,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const override = env.WHALE_DATA_DIR;
  if (override && override.trim()) return pathApi.resolve(override.trim());

  if (platform === "win32") {
    const appData = env.APPDATA || pathApi.join(home, "AppData", "Roaming");
    return pathApi.join(appData, "WhaleChat");
  }
  if (platform === "darwin") {
    return pathApi.join(home, "Library", "Application Support", "WhaleChat");
  }
  const xdg = env.XDG_DATA_HOME || pathApi.join(home, ".local", "share");
  return pathApi.join(xdg, "WhaleChat");
}
