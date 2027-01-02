import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportChatHistory, readMediaBytes, setApiBase, setApiToken } from "../src/api";

beforeEach(() => {
  setApiBase("http://host.test");
  setApiToken("token-123");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("完整聊天历史读取（导出用）", () => {
  it("请求 /export?format=json&chatId=、带令牌，并规范化 replyTo/seq/status/payload.segments", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({
      version: 1,
      exportedAt: 1,
      conversations: [
        {
          id: "chat",
          title: "测试会话",
          messages: [
            {
              id: "m1",
              chatId: "chat",
              sender: "pc",
              ts: 1_700_000_000_000,
              seq: 5,
              status: "read",
              type: "text",
              text: "你好",
              payload: { text: "你好", segments: [{ type: "text", text: "你好" }] },
            },
            {
              id: "m2",
              sender: "dsh",
              ts: 1_700_000_001_000,
              replyTo: "m1",
              type: "image",
              payload: { mediaId: "a".repeat(64), caption: "图注" },
            },
            { id: "bad-no-ts" },
            null,
          ],
        },
        { id: "other", messages: [{ id: "x", ts: 1, sender: "pc", payload: { text: "不该出现" } }] },
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);
    const messages = await exportChatHistory("chat");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://host.test/export?format=json&chatId=chat");
    expect((init?.headers as Record<string, string>)["x-whale-token"]).toBe("token-123");
    expect(messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(messages[0]).toMatchObject({
      id: "m1",
      chatId: "chat",
      sender: "pc",
      ts: 1_700_000_000_000,
      seq: 5,
      status: "read",
      type: "text",
      payload: { type: "text", text: "你好", segments: [{ type: "text", text: "你好" }] },
    });
    expect(messages[1]).toMatchObject({
      id: "m2",
      chatId: "chat",
      sender: "dsh",
      ts: 1_700_000_001_000,
      seq: 2,
      status: "sent",
      replyTo: "m1",
      type: "image",
      payload: { type: "image", mediaId: "a".repeat(64), caption: "图注" },
    });
  });

  it("兼容旧版 {messages} 返回，且不会返回其他会话的消息", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      exportedAt: 1,
      chatId: "chat",
      messages: [
        { id: "old", sender: "pc", ts: 123, type: "text", text: "旧格式", payload: { text: "旧格式" } },
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);
    const messages = await exportChatHistory("chat");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "old", chatId: "chat", status: "sent", payload: { type: "text", text: "旧格式" } });
  });

  it("服务端返回空会话时不拿别的会话兜底；HTTP 失败给出可读错误", async () => {
    const emptyFetch = vi.fn(async () => jsonResponse({ version: 1, conversations: [{ id: "other", messages: [{ id: "x", ts: 1, payload: { text: "别的会话" } }] }] }));
    vi.stubGlobal("fetch", emptyFetch);
    expect(await exportChatHistory("chat")).toEqual([]);
    const failFetch = vi.fn(async () => jsonResponse({ error: "导出暂时不可用" }, 500));
    vi.stubGlobal("fetch", failFetch);
    await expect(exportChatHistory("chat")).rejects.toThrow(/导出暂时不可用/);
    await expect(exportChatHistory("")).rejects.toThrow(/缺少会话 ID/);
  });
});

describe("媒体字节读取（导出用）", () => {
  it("优先走 Electron IPC readMedia，不调用 /media fetch", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const readMedia = vi.fn(async () => bytes);
    const fetchMock = vi.fn(async () => { throw new Error("不应走 fetch"); });
    vi.stubGlobal("window", { whale: { readMedia } });
    vi.stubGlobal("fetch", fetchMock);
    const result = await readMediaBytes("a".repeat(64));
    expect(Array.from(result)).toEqual(Array.from(bytes));
    expect(readMedia).toHaveBeenCalledWith("a".repeat(64));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IPC 报错去掉 Electron 前缀，保留可定位原因", async () => {
    const readMedia = vi.fn(async () => { throw new Error("Error invoking remote method 'media:read': Error: 媒体文件不存在或已被清理"); });
    vi.stubGlobal("window", { whale: { readMedia } });
    await expect(readMediaBytes("a".repeat(64))).rejects.toThrow(/^媒体文件不存在或已被清理$/);
  });
});
