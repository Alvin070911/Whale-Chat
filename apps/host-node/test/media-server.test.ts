import { describe, expect, it } from "vitest";
import { matchesMediaToken } from "../src/host.js";
import {
  contentDisposition,
  detectMediaMime,
  isValidMediaId,
  sanitizeMediaName,
} from "../src/media-server.js";

describe("media id validation", () => {
  it("accepts only lowercase SHA-256 identifiers", () => {
    expect(isValidMediaId("a".repeat(64))).toBe(true);
    expect(isValidMediaId("A".repeat(64))).toBe(false);
    expect(isValidMediaId("a".repeat(63))).toBe(false);
    expect(isValidMediaId("../secret")).toBe(false);
    expect(isValidMediaId("..")).toBe(false);
    expect(isValidMediaId("a".repeat(64) + "/../../secret")).toBe(false);
    expect(isValidMediaId("")).toBe(false);
  });
});

describe("media content validation", () => {
  it("detects content from signatures instead of trusting a caller MIME type", () => {
    expect(detectMediaMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectMediaMime(Buffer.from("<html><script>alert(1)</script></html>"))).toBe("application/octet-stream");
    expect(detectMediaMime(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
  });

  it("sanitizes path separators and control characters from uploaded names", () => {
    expect(sanitizeMediaName("../folder\\\\evil.html")).toBe(".._folder__evil.html");
    expect(sanitizeMediaName("  ")).toBe("file");
    expect(sanitizeMediaName("a\r\nb")).toBe("ab");
  });

  it("defaults untrusted downloads to attachment and only allows explicit safe inline disposition", () => {
    expect(contentDisposition("report.html")).toContain("attachment;");
    expect(contentDisposition("photo.png", "inline")).toContain("inline;");
    expect(contentDisposition("..\\\\x.html")).not.toContain("..\\\\");
  });
});

describe("media bearer authorization", () => {
  it("accepts only active device tokens and safely rejects wrong values", () => {
    const active = new Set(["device-token-one", "device-token-two"]);
    expect(matchesMediaToken("device-token-one", active)).toBe(true);
    expect(matchesMediaToken("device-token-two", active)).toBe(true);
    expect(matchesMediaToken("device-token-three", active)).toBe(false);
    expect(matchesMediaToken("device-token-one-extra", active)).toBe(false);
    expect(matchesMediaToken("", active)).toBe(false);
    expect(matchesMediaToken("device-token-one", new Set())).toBe(false);
  });
});
