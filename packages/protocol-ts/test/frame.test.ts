import { describe, expect, it } from "vitest";
import {
  frameFromJson, frameFromJsonString, frameToJson, frameToJsonString,
  type WireFrame,
} from "../src/index.js";

const samples: WireFrame[] = [
  { type: "hello", deviceId: "dev-1", deviceName: "手机", platform: "android", appVersion: "2.0.0", since: 42, clientNonce: "client-nonce", proof: "client-proof", fullSyncPending: true },
  { type: "welcome", serverName: "ALVIN-PC", cursor: 128, paired: true },
  { type: "pair.request", token: "t1", deviceName: "手机", devicePublicKey: "abc", clientNonce: "client-nonce" },
  { type: "pair.ok", deviceId: "dev-1", serverPublicKey: "srv", pairedAt: 1763000000000, clientNonce: "client-nonce", nonce: "nonce", ciphertext: "ciphertext", tag: "tag" },
  {
    type: "msg",
    message: {
      id: "m1", chatId: "chat", sender: "mobile", ts: 1, seq: 1,
      status: "sent", payload: { type: "text", text: "在" },
    },
  },
  { type: "ack", messageId: "m1", status: "read" },
  { type: "deletions", ids: ["m1", "m2"] },
  { type: "deletions.ack", ids: ["m1", "m2"] },
  { type: "typing", chatId: "chat", typing: true },
  { type: "sync.req", after: 10, limit: 200 },
  { type: "sync.res", messages: [], cursor: 10, hasMore: false },
  { type: "sync.complete", generation: "host-generation", cursor: 128 },
  { type: "sync.complete.ack", generation: "host-generation", cursor: 128 },
  {
    type: "conversations",
    conversations: [
      { id: "chat", title: "聊天", kind: "chat", role: "", updatedAt: 0 },
      { id: "ai:default", title: "大肥鱼", kind: "ai", role: "鲸鱼", updatedAt: 5 },
      {
        id: "ai:luna", title: "小满", kind: "ai", role: "", updatedAt: 6,
        persona: "# 人格卡 · 小满", language: "ja", relationship: "同学",
        avatarMediaId: "abc123", autoTranslate: false,
      },
    ],
  },
  {
    type: "translation", chatId: "ai:luna", messageId: "m1", status: "ready",
    lang: "zh", text: "辛苦啦", sourceLang: "ja", createdAt: 42,
  },
  { type: "call", callId: "c1", signal: "offer", media: "video", sdp: "v=0" },
  { type: "calendar", op: "get", payload: { from: "2026-12-01", to: "2026-12-31" } },
  {
    type: "calendar",
    op: "state",
    payload: {
      from: "2026-12-01",
      to: "2026-12-31",
      items: [
        {
          id: "c_1", seriesId: null, kind: "reminder", title: "吃药", note: "",
          date: "2026-12-27", startTime: "21:00", endTime: null, remindBefore: 0,
          remindAt: 1798376400000, repeat: "none", done: false, doneAt: null,
          remindedAt: null, snoozeUntil: null, author: "mobile", createdAt: 1, updatedAt: 1,
        },
      ],
      undated: [],
      diaries: [{ id: "d_1", date: "2026-12-27", author: "pc", text: "开心", mood: "开心", media: [], createdAt: 2 }],
    },
  },
  { type: "calendar", op: "refresh", payload: {} },
  { type: "calendar", op: "saved", payload: { ok: true, id: "c_1", item: { id: "c_1" } } },
  { type: "calendar", op: "error", payload: { message: "标题不能为空" } },
  { type: "deepseek-status", op: "get" },
  { type: "deepseek-status", op: "refresh" },
  { type: "deepseek-status", status: { state: "operational", stale: false, checking: false } },
  { type: "ping" },
  { type: "pong" },
  { type: "error", code: "unpaired", message: "没配对" },
];

describe("控制帧", () => {
  it("每种帧都能 JSON 往返", () => {
    for (const frame of samples) {
      const decoded = frameFromJsonString(frameToJsonString(frame));
      expect(frameToJson(decoded)).toEqual(frameToJson(frame));
      expect(decoded.type).toBe(frame.type);
    }
  });

  it("版本不兼容直接拒绝", () => {
    expect(() => frameFromJson({ v: 99, type: "ping", body: {} })).toThrow();
  });

  it("未知帧类型拒绝", () => {
    expect(() => frameFromJson({ v: 1, type: "telepathy", body: {} })).toThrow();
  });

  it("sync.req 拒绝负游标和超出上限的分页大小", () => {
    expect(() => frameFromJson({ v: 1, type: "sync.req", body: { after: -1, limit: 200 } })).toThrow();
    expect(() => frameFromJson({ v: 1, type: "sync.req", body: { after: 0, limit: 2_001 } })).toThrow();
    expect(frameFromJson({ v: 1, type: "sync.req", body: { after: 0, limit: 2_000 } }).type).toBe("sync.req");
  });

  it("ack 只接受 delivered/read", () => {
    expect(() => frameFromJson({ v: 1, type: "ack", body: { messageId: "m", status: "sent" } })).toThrow();
  });

  it("calendar 帧：op 必填、payload 缺省为空对象", () => {
    const frame = frameFromJson({ v: 1, type: "calendar", body: { op: "refresh" } });
    expect(frame.type).toBe("calendar");
    if (frame.type === "calendar") {
      expect(frame.op).toBe("refresh");
      expect(frame.payload).toEqual({});
    }
    expect(() => frameFromJson({ v: 1, type: "calendar", body: {} })).toThrow();
    expect(() =>
      frameFromJson({ v: 1, type: "calendar", body: { op: "state", payload: [] } }),
    ).toThrow();
  });

  it("会话新字段在 conversations 帧里不丢", () => {
    const json = frameToJson({
      type: "conversations",
      conversations: [{
        id: "ai:x", title: "x", kind: "ai", role: "", updatedAt: 1,
        persona: "你是小满", language: "ja", relationship: "朋友", avatarMediaId: "m1", autoTranslate: false,
      }],
    });
    const body = json["body"] as Record<string, unknown>;
    const conv = (body["conversations"] as Record<string, unknown>[])[0]!;
    expect(conv["persona"]).toBe("你是小满");
    expect(conv["language"]).toBe("ja");
    expect(conv["relationship"]).toBe("朋友");
    expect(conv["avatarMediaId"]).toBe("m1");
    expect(conv["autoTranslate"]).toBe(false);
    const decoded = frameFromJson({ v: 1, type: "conversations", body });
    expect(decoded.type).toBe("conversations");
    if (decoded.type === "conversations") {
      expect(decoded.conversations[0]?.persona).toBe("你是小满");
      expect(decoded.conversations[0]?.autoTranslate).toBe(false);
    }
  });

  it("deepseek-status 帧：op 只接受 get/refresh，status 必须是对象", () => {
    expect(() => frameFromJson({ v: 1, type: "deepseek-status", body: { op: "reset" } })).toThrow();
    expect(() => frameFromJson({ v: 1, type: "deepseek-status", body: { status: [] } })).toThrow();
    expect(() => frameFromJson({ v: 1, type: "deepseek-status", body: {} })).toThrow();
    const frame = frameFromJson({ v: 1, type: "deepseek-status", body: { op: "refresh" } });
    expect(frame.type).toBe("deepseek-status");
    if (frame.type === "deepseek-status") {
      expect(frame.op).toBe("refresh");
      expect(frame.status).toBeUndefined();
    }
  });
});
