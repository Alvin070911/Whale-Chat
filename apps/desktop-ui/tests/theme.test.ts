import { describe, expect, it } from "vitest";
import { normalizeThemeMode, resolveTheme } from "../src/theme";

describe("theme preference", () => {
  it("defaults to system for missing or unknown values", () => {
    expect(normalizeThemeMode(undefined)).toBe("system");
    expect(normalizeThemeMode("sepia")).toBe("system");
    expect(normalizeThemeMode("dark")).toBe("dark");
    expect(normalizeThemeMode("light")).toBe("light");
  });

  it("follows the OS preference in system mode", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });

  it("keeps explicit light/dark overrides", () => {
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
});
