import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import {
  SecureChannel,
  WhaleIdentity,
  WireFrame,
  b64,
  createClientHelloProof,
  deriveSessionSecret,
  frameFromJson,
  frameToJson,
  fromB64,
  parsePairing,
  unwrapSessionSecret,
} from "@whale/protocol";

import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

type ReportedState = "operational" | "degraded" | "partial_outage" | "full_outage" | "maintenance";

/** 模拟 Android 端的最小安全 WS 客户端（与 calendar-ws.test.ts 同一套字节协议）。 */
class TestClient {
  identity = WhaleIdentity.generate();
  channel: SecureChannel | null = null;
  master: Buffer | null = null;
  received: WireFrame[] = [];
  private pendingClientNonce: Buffer | null = null;

  private constructor(private readonly socket: WebSocket) {}

  static async connect(port: number): Promise<TestClient> {
    const socket = new WebSocket("wss://127.0.0.1:" + port, { rejectUnauthorized: false, servername: "whalechat.local" });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const client = new TestClient(socket);
    socket.on("message", (data: Buffer) => void client.onData(data.toString()));
    return client;
  }

  private async onData(raw: string): Promise<void> {
    const json = JSON.parse(raw) as Record<string, unknown>;
    if ("e" in json && "c" in json) {
      if (!this.channel) return;
      this.received.push(frameFromJson(this.channel.open(json)));
      return;
    }
    if (json["type"] === "session.init") {
      const body = json["body"] as Record<string, string>;
      const nonce = this.pendingClientNonce;
      if (!this.master || !nonce || body.clientNonce !== b64(nonce)) return;
      const sessionKey = unwrapSessionSecret(this.master, nonce, {
        nonce: body.nonce, ciphertext: body.ciphertext, tag: body.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
      return;
    }
    const frame = frameFromJson(json);
    if (frame.type === "pair.ok") {
      const nonce = this.pendingClientNonce;
      if (!nonce || frame.clientNonce !== b64(nonce)) throw new Error("pair handshake nonce mismatch");
      this.master = deriveSessionSecret(this.identity, fromB64(frame.serverPublicKey));
      const sessionKey = unwrapSessionSecret(this.master, nonce, {
        nonce: frame.nonce, ciphertext: frame.ciphertext, tag: frame.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
    }
    this.received.push(frame);
  }

  sendPlain(frame: WireFrame): void {
    if (frame.type === "hello" || frame.type === "pair.request") {
      const nonce = randomBytes(32);
      this.pendingClientNonce = nonce;
      this.channel = null;
      const withNonce = frame.type === "hello"
        ? {
            ...frame,
            clientNonce: b64(nonce),
            proof: b64(this.master ? createClientHelloProof(this.master, frame.deviceId, nonce) : randomBytes(32)),
          } as WireFrame
        : { ...frame, clientNonce: b64(nonce) } as WireFrame;
      this.socket.send(JSON.stringify(frameToJson(withNonce)));
      return;
    }
    this.socket.send(JSON.stringify(frameToJson(frame)));
  }

  send(frame: WireFrame): void {
    if (!this.channel) {
      this.sendPlain(frame);
      return;
    }
    this.socket.send(JSON.stringify(this.channel.seal(frameToJson(frame))));
  }

  async pair(code: string, name = "测试手机"): Promise<void> {
    const payload = parsePairing(code);
    this.sendPlain({
      type: "pair.request",
      token: payload.token,
      deviceName: name,
      devicePublicKey: this.identity.publicKeyBase64,
    });
    const welcome = await this.waitFor("welcome");
    if (welcome.type === "welcome" && welcome.fullSyncRequired) {
      const snapshot = await this.waitFor("deletion.snapshot");
      if (snapshot.type !== "deletion.snapshot") throw new Error("initial deletion snapshot missing");
      this.send({
        type: "deletion.snapshot.ack",
        snapshotId: snapshot.snapshotId,
        generation: snapshot.generation,
        through: snapshot.through,
      });
      this.send({ type: "ping" });
      await this.waitFor("pong");
      this.send({ type: "sync.req", after: 0, limit: 500 });
      const sync = await this.waitFor("sync.res");
      if (sync.type !== "sync.res") throw new Error("initial history sync missing");
      this.send({ type: "sync.complete", generation: snapshot.generation, cursor: welcome.cursor });
      const ack = await this.waitFor("sync.complete.ack");
      if (ack.type !== "sync.complete.ack") throw new Error("initial full sync ACK missing");
    }
  }

  async waitFor(type: string, timeoutMs = 4000): Promise<WireFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((frame) => frame.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到帧: " + type + "，收到 " + this.received.map((f: any) => f.type).join(","));
  }

  async waitForStatus(predicate: (status: any) => boolean, timeoutMs = 4000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((frame) => {
        if (frame.type !== "deepseek-status") return false;
        const status = (frame as { status?: any }).status;
        return !!status && predicate(status);
      });
      if (found) return (found as { status?: any }).status;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到 deepseek-status 帧，收到 " + this.received.map((f: any) => f.type + (f.op ? ":" + f.op : "")).join(","));
  }

  close(): void {
    this.socket.close();
  }
}

function summaryPayload(state: ReportedState) {
  return {
    schema_version: "1.0",
    generated_at: "2026-12-01T07:19:40Z",
    poll_after_seconds: 30,
    max_stale_seconds: 120,
    page: { name: "DeepSeek", url: "https://status.deepseek.com" },
    overall: { status: state },
    ongoing_incidents: state === "operational" ? [] : [{
      id: "inc-1",
      title: state === "degraded" ? "API 性能下降" : "服务中断",
      phase: "investigating",
      impact: state,
      updated_at: "2027-01-02T12:00:00Z",
      last_update: { at: "2027-01-02T12:00:00Z", message: "正在排查" },
      affected_components: [{ name: "API 服务" }],
    }],
    in_progress_maintenances: [],
    scheduled_maintenances: [],
  };
}

describe("DeepSeek 状态主机接口", () => {
  let host: HostService;
  let dir: string;
  let base: string;
  let state: ReportedState;
  let gate: Promise<void> | null;
  let releaseGate: (() => void) | null;
  const fetchCalls: Array<{ url: string; ifNoneMatch?: string }> = [];
  const clients: TestClient[] = [];

  const call = async (method: string, route: string): Promise<{ status: number; body: any }> => {
    const response = await fetch(base + route, {
      method,
      headers: { "x-whale-token": host.apiToken },
    });
    return { status: response.status, body: await response.json() };
  };

  const waitForEvent = async (predicate: (data: any) => boolean, timeoutMs = 4000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate(lastStatusEvent)) return lastStatusEvent;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到 deepseek-status 事件");
  };

  let lastStatusEvent: any = null;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "whale-ds-status-"));
    state = "operational";
    gate = null;
    releaseGate = null;
    fetchCalls.length = 0;
    lastStatusEvent = null;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url: String(input), ifNoneMatch: headers["if-none-match"] });
      if (gate) await gate;
      const now = Date.now();
      return new Response(JSON.stringify(summaryPayload(state)), {
        status: 200,
        headers: {
          "content-type": "application/json",
          etag: '"etag-' + state + '"',
          "x-status-validated-at": new Date(now).toISOString(),
        },
      });
    }) as typeof fetch;
    host = new HostService(resolvePaths(dir), {
      deepseekStatusFetch: fakeFetch,
      deepseekStatusNow: () => Date.now(),
      deepseekStatusRandom: () => 0.5,
      deepseekStatusPollMinMs: 5_000,
    });
    host.on("event", (event: { type: string; data?: unknown }) => {
      if (event.type === "deepseek-status") lastStatusEvent = event.data;
    });
    host.init();
    await host.start();
    base = "http://127.0.0.1:" + host.apiPort;
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      try { client.close(); } catch { /* 已断开 */ }
    }
    await host.stop();
    await host.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 偶发句柄还没放完 */ }
  });

  it("GET 立即返回不阻塞，后台刷新完成后通过事件推送；POST 强制刷新带最新状态", async () => {
    gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const startedAt = Date.now();
    const first = await call("GET", "/deepseek-status");
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(first.status).toBe(200);
    expect(first.body.state).toBe("unknown");
    expect(first.body.checking).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe("https://status.deepseek.com/api/widget/v1/summary.json?lang=zh");

    releaseGate?.();
    const pushed = await waitForEvent((data) => data?.state === "operational");
    expect(pushed.reportedState).toBe("operational");
    expect(pushed.statusPageUrl).toBe("https://status.deepseek.com/");
    expect(pushed.validatedAt).toBeGreaterThan(0);

    const cached = await call("GET", "/deepseek-status");
    expect(cached.body.state).toBe("operational");
    expect(cached.body.checking).toBe(false);
    expect(cached.body.ongoingIncidents).toEqual([]);

    state = "degraded";
    const refreshed = await call("POST", "/deepseek-status/refresh");
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.state).toBe("degraded");
    expect(refreshed.body.ongoingIncidents[0]).toMatchObject({
      title: "API 性能下降",
      lastUpdate: { message: "正在排查" },
      affectedComponents: ["API 服务"],
    });
    // 手动刷新必须跳过 ETag 强制拉取（不能被 304 挡回去）
    expect(fetchCalls[fetchCalls.length - 1]!.ifNoneMatch).toBeUndefined();
    const afterRefresh = await call("GET", "/deepseek-status");
    expect(afterRefresh.body.state).toBe("degraded");
    expect(afterRefresh.body.reportedState).toBe("degraded");

    // 未带令牌访问被拒绝
    const denied = await fetch(base + "/deepseek-status");
    expect(denied.status).toBe(401);
  });

  it("手机 WS：get 帧收到当前状态，refresh 帧触发强制刷新并广播给手机", async () => {
    host.beginPairing();
    const client = await TestClient.connect(host.wsPort);
    clients.push(client);
    await client.pair(host.pairingCode!);

    // 首次连接没有任何状态广播，先请求当前值（可能还是 unknown/checking），随后主机广播最新
    client.send({ type: "deepseek-status", op: "get" });
    const initial = await client.waitForStatus(() => true);
    expect(initial.statusPageUrl).toBe("https://status.deepseek.com/");
    const ready = await client.waitForStatus((status) => status.state === "operational" && status.checking === false);
    expect(ready.checking).toBe(false);
    expect(fetchCalls).toHaveLength(1);

    state = "degraded";
    client.send({ type: "deepseek-status", op: "refresh" });
    const degraded = await client.waitForStatus((status) => status.state === "degraded");
    expect(degraded.ongoingIncidents[0].title).toBe("API 性能下降");
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.ifNoneMatch).toBeUndefined();

    // 其他手机连接也应收到广播（状态对所有 AI 会话一致）
    host.beginPairing();
    const second = await TestClient.connect(host.wsPort);
    clients.push(second);
    await second.pair(host.pairingCode!);
    state = "maintenance";
    const maintenance = await call("POST", "/deepseek-status/refresh");
    expect(maintenance.body.state).toBe("maintenance");
    const pushedToSecond = await second.waitForStatus((status) => status.state === "maintenance");
    expect(pushedToSecond.state).toBe("maintenance");
  });
});
