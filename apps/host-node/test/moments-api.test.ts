import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

let host: HostService;
let dir: string;
let base: string;

const sseClients: { close: () => void }[] = [];

interface SseClient {
  events: { type: string; data?: any }[];
  waitForEvent(type: string, predicate?: (event: any) => boolean, timeoutMs?: number): Promise<any>;
  waitForCount(type: string, count: number, timeoutMs?: number): Promise<void>;
  close(): void;
}

/** 直接读 /events 的 SSE 文本流（隔离端口，随机端口=0）。 */
async function openSse(route: string): Promise<SseClient> {
  const controller = new AbortController();
  const separator = route.includes("?") ? "&" : "?";
  const response = await fetch(base + route + separator + "token=" + encodeURIComponent(host.apiToken), {
    signal: controller.signal,
    headers: { accept: "text/event-stream" },
  });
  expect(response.ok).toBe(true);
  const events: { type: string; data?: any }[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const chunk = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {
              // 忽略坏行
            }
          }
          index = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // abort 导致的中断
    }
  })();
  const client: SseClient = {
    events,
    async waitForEvent(type, predicate = () => true, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find((event) => event.type === type && predicate(event));
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(
        "等不到 SSE 事件 " + type + "，已收到: " + events.map((event) => event.type).join(",") + "（pump=" + String(pump ? "on" : "off") + "）",
      );
    },
    async waitForCount(type, count, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (events.filter((event) => event.type === type).length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error("等不到第 " + count + " 个 " + type + " 事件，已收到: " + events.map((event) => event.type).join(","));
    },
    close() {
      controller.abort();
      void pump;
    },
  };
  sseClients.push(client);
  return client;
}

async function call(method: string, route: string, body?: unknown, withToken = true): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (withToken) headers["x-whale-token"] = host.apiToken;
  const response = await fetch(base + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "whale-moments-api-"));
  host = new HostService(resolvePaths(dir));
  host.init();
  await host.start();
  base = "http://127.0.0.1:" + host.apiPort;
});

afterEach(async () => {
  for (const client of sseClients.splice(0)) client.close();
  await host.stop();
  await host.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("空间说说 REST", () => {
  it("POST /moments 必须带令牌；author=dsh 可写入，未知 author 落成 pc；空内容 400", async () => {
    const denied = await call("POST", "/moments", { author: "dsh", text: "没令牌" }, false);
    expect(denied.status).toBe(401);

    const byDsh = await call("POST", "/moments", { author: "dsh", text: "  自动发的说说  " });
    expect(byDsh.status).toBe(200);
    expect(byDsh.body.moment.author).toBe("dsh");
    expect(byDsh.body.moment.text).toBe("自动发的说说");
    expect(byDsh.body.moment.images).toEqual([]);

    const byPc = await call("POST", "/moments", { text: "我发的说说" });
    expect(byPc.body.moment.author).toBe("pc");

    const unknown = await call("POST", "/moments", { author: "someone", text: "没有作者" });
    expect(unknown.body.moment.author).toBe("pc");

    const empty = await call("POST", "/moments", { author: "dsh", text: "   " });
    expect(empty.status).toBe(400);

    const list = await call("GET", "/moments");
    expect(list.status).toBe(200);
    expect(list.body.moments).toHaveLength(3);
    // created_at 可能同毫秒，顺序不保证；只核对内容与作者
    expect(list.body.moments.map((item: any) => item.text).sort()).toEqual(["我发的说说", "没有作者", "自动发的说说"].sort());
    expect(list.body.moments.filter((item: any) => item.author === "dsh").map((item: any) => item.text)).toEqual(["自动发的说说"]);
    expect(list.body.moments.filter((item: any) => item.author === "pc")).toHaveLength(2);
  });

  it("评论可带 author=dsh；点赞仍按 pc；只能删 pc 的评论", async () => {
    const created = await call("POST", "/moments", { author: "dsh", text: "主人发的说说" });
    const id = created.body.moment.id;

    const liked = await call("POST", "/moments/like", { id });
    expect(liked.status).toBe(200);
    expect(liked.body.moments[0].likes).toEqual(["pc"]);

    const commented = await call("POST", "/moments/comment", { id, author: "dsh", text: "大肥鱼来评论" });
    expect(commented.status).toBe(200);
    expect(commented.body.moments[0].comments[0]).toMatchObject({ author: "dsh", text: "大肥鱼来评论" });
    const dshCommentId = commented.body.moments[0].comments[0].id;

    // 只能删 pc 的评论：删 dsh 的评论不会生效
    await call("POST", "/moments/comment/delete", { id: dshCommentId });
    const afterDelete = await call("GET", "/moments");
    expect(afterDelete.body.moments[0].comments).toHaveLength(1);

    const pcComment = await call("POST", "/moments/comment", { id, text: "我自己的评论" });
    const pcCommentId = pcComment.body.moments[0].comments.find((item: any) => item.author === "pc").id;
    await call("POST", "/moments/comment/delete", { id: pcCommentId });
    const afterPcDelete = await call("GET", "/moments");
    expect(afterPcDelete.body.moments[0].comments.map((item: any) => item.author)).toEqual(["dsh"]);
  });

  it("行为默认值带自动发说说的保守默认；POST /behavior 可覆盖", async () => {
    const initial = await call("GET", "/behavior");
    expect(initial.status).toBe(200);
    expect(initial.body.momentsAutoMaxPerDay).toBe(1);
    expect(initial.body.momentsAutoMinGapMs).toBe(4 * 60 * 60 * 1000);
    expect(initial.body.momentsAutoQuietStart).toBe(23);
    expect(initial.body.momentsAutoQuietEnd).toBe(7);
    expect(initial.body.proactiveMaxPerDay).toBe(2);

    const saved = await call("POST", "/behavior", {
      momentsAutoMaxPerDay: 2,
      momentsAutoMinGapMs: 2 * 60 * 60 * 1000,
      momentsAutoQuietStart: 22,
      momentsAutoQuietEnd: 8,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.momentsAutoMaxPerDay).toBe(2);
    expect(saved.body.momentsAutoMinGapMs).toBe(2 * 60 * 60 * 1000);
    expect(saved.body.momentsAutoQuietStart).toBe(22);
    expect(saved.body.momentsAutoQuietEnd).toBe(8);
    // 其他行为默认值不能被覆盖掉
    expect(saved.body.proactiveMaxPerDay).toBe(2);
    expect(saved.body.typoRate).toBe(0.03);

    const again = await call("GET", "/behavior");
    expect(again.body.momentsAutoMaxPerDay).toBe(2);
    expect(again.body.momentsAutoQuietStart).toBe(22);

    // 0 = 关闭也能存下来
    const off = await call("POST", "/behavior", { momentsAutoMaxPerDay: 0 });
    expect(off.body.momentsAutoMaxPerDay).toBe(0);
    expect(off.body.momentsAutoMinGapMs).toBe(2 * 60 * 60 * 1000);
  });

  it("POST /moments 后 /events 收到 moments 事件；点赞、评论、删除也各自广播", async () => {
    const ui = await openSse("/events");
    await new Promise((resolve) => setTimeout(resolve, 40));

    const created = await call("POST", "/moments", { author: "dsh", text: "自动说说来啦" });
    const id = created.body.moment.id;
    await ui.waitForEvent("moments");
    expect(ui.events.filter((event) => event.type === "moments")).toHaveLength(1);

    await call("POST", "/moments/like", { id });
    await ui.waitForCount("moments", 2);

    await call("POST", "/moments/comment", { id, text: "评论一下" });
    await ui.waitForCount("moments", 3);

    await call("DELETE", "/moments?id=" + encodeURIComponent(id));
    await ui.waitForCount("moments", 4);
    const list = await call("GET", "/moments");
    expect(list.body.moments).toEqual([]);
  });

  it("没有 UI 在线时也能创建；之后 /events 连上不会补发旧事件", async () => {
    const created = await call("POST", "/moments", { author: "dsh", text: "没人看着也能发" });
    expect(created.status).toBe(200);
    const ui = await openSse("/events");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(ui.events.filter((event) => event.type === "moments")).toHaveLength(0);
  });
});
