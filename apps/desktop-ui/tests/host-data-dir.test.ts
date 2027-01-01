import { describe, expect, it } from "vitest";
import { resolveHostDataDir } from "../electron/host-data-dir.js";

describe("Electron Host data directory", () => {
  it("honors the shared WHALE_DATA_DIR override", () => {
    expect(resolveHostDataDir("linux", { WHALE_DATA_DIR: "/tmp/whale-data" }, "/home/user"))
      .toBe("/tmp/whale-data");
  });

  it("matches Host's Windows AppData location", () => {
    expect(resolveHostDataDir("win32", { APPDATA: "C:\\Users\\user\\AppData\\Roaming" }, "C:\\Users\\user"))
      .toBe("C:\\Users\\user\\AppData\\Roaming\\WhaleChat");
  });

  it("matches Host's macOS Application Support location", () => {
    expect(resolveHostDataDir("darwin", {}, "/Users/user"))
      .toBe("/Users/user/Library/Application Support/WhaleChat");
  });

  it("uses XDG_DATA_HOME rather than Electron's separate config directory on Linux", () => {
    expect(resolveHostDataDir("linux", { XDG_DATA_HOME: "/home/user/.local/share" }, "/home/user"))
      .toBe("/home/user/.local/share/WhaleChat");
  });
});
