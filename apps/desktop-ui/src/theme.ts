export type ThemeMode = "system" | "light" | "dark";

/** Unknown or missing legacy preferences follow the operating system. */
export function normalizeThemeMode(value: unknown): ThemeMode {
  return value === "dark" || value === "light" ? value : "system";
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): "dark" | "light" {
  if (mode === "dark") return "dark";
  if (mode === "light") return "light";
  return systemDark ? "dark" : "light";
}
