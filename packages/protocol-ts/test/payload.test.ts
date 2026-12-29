import { describe, expect, it } from "vitest";

import { payloadFromJson, payloadToJson, type LinkCardData, type TextPayload } from "../src/payload.js";

const card: LinkCardData = {
  url: "https://www.bilibili.com/video/BV1GJ411x7h7",
  domain: "bilibili.com",
  siteId: "bilibili",
  siteName: "哔哩哔哩",
  kind: "video",
  title: "测试视频",
  description: "简介",
  author: "UP 主",
  duration: "03:33",
  stats: ["▶ 1.1 亿", "弹幕 15.4 万"],
  imageMediaId: "img1",
  avatarMediaId: "ava1",
  faviconMediaId: "fav1",
};

describe("text payload 的链接分段", () => {
  it("文字-卡片-文字 顺序与字段完整往返", () => {
    const payload: TextPayload = {
      type: "text",
      text: "看这个 https://www.bilibili.com/video/BV1GJ411x7h7 笑死",
      segments: [
        { type: "text", text: "看这个 " },
        { type: "link", card },
        { type: "text", text: " 笑死" },
      ],
    };
    const json = payloadToJson(payload);
    expect(json.text).toContain("https://www.bilibili.com");
    expect(json.segments).toHaveLength(3);
    const back = payloadFromJson("text", json);
    expect(back).toEqual(payload);
  });

  it("老消息（没有 segments）保持原样", () => {
    const json = payloadToJson({ type: "text", text: "旧消息" });
    expect(json).toEqual({ text: "旧消息" });
    expect(payloadFromJson("text", json)).toEqual({ type: "text", text: "旧消息" });
  });

  it("非法分段/卡片会被拒绝", () => {
    expect(() => payloadFromJson("text", { text: "x", segments: "bad" })).toThrow(/segments/);
    expect(() => payloadFromJson("text", { text: "x", segments: [{ type: "link", card: { ...card, kind: "nope" } }] })).toThrow(/卡片类型/);
    expect(() => payloadFromJson("text", { text: "x", segments: [{ type: "link", card: { ...card, url: "" } }] })).toThrow();
    expect(() => payloadFromJson("text", { text: "x", segments: [{ type: "wat" }] })).toThrow(/分段类型/);
  });
});
