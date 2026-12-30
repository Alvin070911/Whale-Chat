import { describe, expect, it } from "vitest";
import { isValidMediaId } from "../src/media-server.js";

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
