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

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(base + route, {
    method,
    headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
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
  dir = mkdtempSync(path.join(tmpdir(), "whale-task-api-"));
  host = new HostService(resolvePaths(dir));
  host.init();
  await host.start();
  base = "http://127.0.0.1:" + host.apiPort;
});

afterEach(async () => {
  await host.stop();
  host.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("REST /task（AI 正在干什么 / 翻唱进度条）", () => {
  it("任务可开始、带提示更新；removed 立刻收掉，再收一次返回 null", async () => {
    const created = await call("POST", "/task", {
      id: "ai-1", chatId: "ai:default", kind: "ai", stage: "thinking", label: "正在想…", percent: -1,
    });
    expect(created.status).toBe(200);
    expect(created.body.task).toMatchObject({
      id: "ai-1", chatId: "ai:default", kind: "ai", stage: "thinking", label: "正在想…", percent: -1, status: "running",
    });

    const updated = await call("POST", "/task", {
      id: "ai-1", chatId: "ai:default", kind: "ai", stage: "voice", label: "正在配音…", note: "可能要等 10~40 秒", percent: -1,
    });
    expect(updated.body.task).toMatchObject({
      label: "正在配音…", note: "可能要等 10~40 秒", status: "running",
    });
    const state = await call("GET", "/state");
    expect(state.body.tasks).toHaveLength(1);
    expect(state.body.tasks[0]).toMatchObject({ id: "ai-1", label: "正在配音…", note: "可能要等 10~40 秒" });

    const removed = await call("POST", "/task", { id: "ai-1", chatId: "ai:default", removed: true });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true, removed: "ai-1" });
    const after = await call("GET", "/state");
    expect(after.body.tasks).toEqual([]);

    const again = await call("POST", "/task", { id: "ai-1", chatId: "ai:default", removed: true });
    expect(again.body).toEqual({ ok: true, removed: null });
  });

  it("done 任务保留完成状态和提示，让界面能看到「配音好了」", async () => {
    await call("POST", "/task", { id: "ai-done", chatId: "ai:default", kind: "ai", label: "正在配音…", note: "稍等", percent: -1 });
    const done = await call("POST", "/task", {
      id: "ai-done", chatId: "ai:default", kind: "ai", status: "done", label: "配音好了", note: "", percent: 100,
    });
    expect(done.body.task).toMatchObject({ status: "done", label: "配音好了", percent: 100 });
    const state = await call("GET", "/state");
    const task = state.body.tasks.find((item: any) => item.id === "ai-done");
    expect(task).toMatchObject({ status: "done", label: "配音好了", percent: 100 });
    expect(task.note).toBeUndefined();
  });
});
