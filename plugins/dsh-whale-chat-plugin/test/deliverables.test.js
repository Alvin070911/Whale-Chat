import { describe, expect, it } from "vitest";
import { channelRuleLine, deliverableRuleLine } from "../index.js";

describe("大肥鱼发文件：提示词规则", () => {
  it("频道规则把 present 提交的文件列为能发出去的东西", () => {
    const line = channelRuleLine();
    expect(line).toContain("鲸聊");
    expect(line).toContain("present");
    expect(line).toContain("文件");
    expect(line).toMatch(/QQ|分享/);
  });

  it("发文件规则要求用 present、写完整绝对路径，别只说发给你了", () => {
    const line = deliverableRuleLine();
    expect(line).toContain("present");
    expect(line).toContain("绝对路径");
    expect(line).toContain("自动发进鲸聊");
    expect(line).toMatch(/不要只说/);
  });
});
