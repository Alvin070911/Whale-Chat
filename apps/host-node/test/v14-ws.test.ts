import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  SecureChannel, WhaleIdentity, WireFrame, b64, createClientHelloProof, deriveMediaToken, deriveSessionSecret, frameFromJson, frameToJson, fromB64,
  parsePairing, unwrapSessionSecret,
} from "@whale/protocol";
import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";
import { fetchTls } from "./tls-test-utils.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class TestClient {
  identity = WhaleIdentity.generate();
  channel: SecureChannel | null = null;
  master: Buffer | null = null;
  received: WireFrame[] = [];
  private pendingClientNonce: Buffer | null = null;
  private constructor(private readonly socket: WebSocket) {}
  static async connect(port: number): Promise<TestClient> {
    const socket = new WebSocket("wss://127.0.0.1:" + port, { rejectUnauthorized: false, servername: "whalechat.local" });
    await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
    const client = new TestClient(socket);
    socket.on("message", (data: Buffer) => {
      try {
        const json = JSON.parse(data.toString()) as Record<string, unknown>;
        if ("e" in json && "c" in json) {
          if (client.channel) client.received.push(frameFromJson(client.channel.open(json)));
          return;
        }
        if (json["type"] === "session.init") {
          const body = json["body"] as Record<string, string>;
          const nonce = client.pendingClientNonce;
          if (!client.master || !nonce || body.clientNonce !== b64(nonce)) return;
          const sessionKey = unwrapSessionSecret(client.master, nonce, {
            nonce: body.nonce, ciphertext: body.ciphertext, tag: body.tag,
          });
          client.channel = SecureChannel.forClient(sessionKey);
          client.pendingClientNonce = null;
          return;
        }
        const frame = frameFromJson(json);
        if (frame.type === "pair.ok") {
          const nonce = client.pendingClientNonce;
          if (!nonce || frame.clientNonce !== b64(nonce)) throw new Error("pair handshake nonce mismatch");
          const master = deriveSessionSecret(client.identity, fromB64(frame.serverPublicKey));
          client.master = master;
          const sessionKey = unwrapSessionSecret(master, nonce, {
            nonce: frame.nonce, ciphertext: frame.ciphertext, tag: frame.tag,
          });
          client.channel = SecureChannel.forClient(sessionKey);
          client.pendingClientNonce = null;
        }
        client.received.push(frame);
      } catch { /* ignore */ }
    });
    return client;
  }
  private sendPlain(frame: WireFrame) {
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
  send(frame: WireFrame) {
    if (!this.channel) return this.sendPlain(frame);
    this.socket.send(JSON.stringify(this.channel.seal(frameToJson(frame))));
  }
  async waitFor<T>(predicate: (frame: WireFrame) => T | false | null | undefined, label: string, timeout = 4000): Promise<T> {
    const start = Date.now();
    for (;;) {
      for (const frame of this.received) {
        const value = predicate(frame);
        if (value) return value;
      }
      if (Date.now() - start > timeout) {
        const errors = this.received.filter((frame) => frame.type === "error");
        throw new Error("等不到 " + label + "，收到 " + this.received.map((f) => f.type).join(",") +
          "；错误帧=" + JSON.stringify(errors));
      }
      await sleep(15);
    }
  }
  sendRawJson(frame: Record<string, unknown>) { this.socket.send(JSON.stringify(frame)); }
  close() { this.socket.close(); }
}

const cleanups: Array<{ host: HostService; dir: string; client?: TestClient }> = [];
afterEach(async () => {
  while (cleanups.length) {
    const item = cleanups.pop()!;
    try { item.client?.close(); } catch { /* ignore */ }
    try { await item.host.stop(); } catch { /* ignore */ }
    try { item.host.dispose(); } catch { /* ignore */ }
    try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function pairedHost() {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-ws-"));
  const host = new HostService(resolvePaths(dir), { translationTimeoutMs: 1500 });
  cleanups.push({ host, dir });
  host.init();
  await host.start();
  host.beginPairing();
  const client = await TestClient.connect(host.wsPort);
  cleanups[cleanups.length - 1]!.client = client;
  const payload = parsePairing(host.pairingCode!);
  client.send({ type: "pair.request", token: payload.token, deviceName: "测试手机", devicePublicKey: client.identity.publicKeyBase64 });
  await client.waitFor((f) => f.type === "pair.ok" ? f : false, "pair.ok");
  const welcome = await client.waitFor((f) => f.type === "welcome" ? f : false, "welcome");
  if (welcome.type !== "welcome") throw new Error("initial welcome frame missing");
  const entry = Array.from((host as any).connections.values())[0] as any;
  if (!entry) throw new Error("paired WebSocket was not registered on Host");
  if (entry.fullSyncRequired || entry.deletionSyncRequired) {
    if (!welcome.fullSyncRequired || !welcome.deletionSyncRequired) {
      throw new Error("Host sync barrier disagrees with welcome: " + JSON.stringify({
        fullSyncRequired: entry.fullSyncRequired,
        deletionSyncRequired: entry.deletionSyncRequired,
        welcomeFullSyncRequired: welcome.fullSyncRequired,
        welcomeDeletionSyncRequired: welcome.deletionSyncRequired,
      }));
    }
    const snapshot = await client.waitFor((f) => f.type === "deletion.snapshot" ? f : false, "deletion.snapshot");
    if (snapshot.type !== "deletion.snapshot") throw new Error("initial deletion snapshot missing");
    client.send({
      type: "deletion.snapshot.ack",
      snapshotId: snapshot.snapshotId,
      generation: snapshot.generation,
      through: snapshot.through,
    });
    const pongStart = client.received.length;
    client.send({ type: "ping" });
    await client.waitFor((f) => f.type === "pong" && client.received.indexOf(f) >= pongStart, "deletion snapshot ACK processed");

    let cursor = 0;
    for (;;) {
      const syncStart = client.received.length;
      client.send({ type: "sync.req", after: cursor, limit: 500 });
      const sync = await client.waitFor((f) => f.type === "sync.res" && client.received.indexOf(f) >= syncStart ? f : false, "initial sync.res");
      if (sync.type !== "sync.res") throw new Error("initial history sync missing");
      cursor = sync.cursor;
      if (!sync.hasMore) break;
    }

    const completeStart = client.received.length;
    client.send({ type: "sync.complete", generation: snapshot.generation, cursor: welcome.cursor });
    const ack = await client.waitFor(
      (f) => f.type === "sync.complete.ack" && client.received.indexOf(f) >= completeStart ? f : false,
      "initial sync.complete.ack",
    );
    if (ack.type !== "sync.complete.ack") throw new Error("initial full sync ACK missing");
  }
  const finalEntry = Array.from((host as any).connections.values())[0] as any;
  if (finalEntry?.fullSyncRequired || finalEntry?.deletionSyncRequired ||
      !finalEntry?.deletionSnapshotAcked || finalEntry?.deletionSnapshotId !== null) {
    throw new Error("pairedHost returned before the Host sync barrier closed: " + JSON.stringify({
      fullSyncRequired: finalEntry?.fullSyncRequired,
      deletionSyncRequired: finalEntry?.deletionSyncRequired,
      deletionSnapshotAcked: finalEntry?.deletionSnapshotAcked,
      deletionSnapshotId: finalEntry?.deletionSnapshotId,
    }));
  }
  return { host, client };
}

describe("v1.5 client upgrade boundary", () => {
  it("returns an actionable upgrade error for legacy hello and pair.request frames", async () => {
    const { host } = await pairedHost();
    const legacyHello = await TestClient.connect(host.wsPort);
    legacyHello.sendRawJson({
      v: 1,
      type: "hello",
      body: {
        deviceId: "legacy-device",
        deviceName: "旧版 Android",
        platform: "android",
        appVersion: "1.4.0",
        since: 0,
      },
    });
    const helloError = await legacyHello.waitFor(
      (frame) => frame.type === "error" && frame.code === "client_upgrade_required" ? frame : false,
      "旧 hello 升级提示",
    );
    expect(helloError.message).toContain("同时升级 Windows 主机与 Android");
    legacyHello.close();

    const legacyPair = await TestClient.connect(host.wsPort);
    legacyPair.sendRawJson({
      v: 1,
      type: "pair.request",
      body: { token: "old-token", deviceName: "旧版 Android", devicePublicKey: "old-key" },
    });
    const pairError = await legacyPair.waitFor(
      (frame) => frame.type === "error" && frame.code === "client_upgrade_required" ? frame : false,
      "旧 pair.request 升级提示",
    );
    expect(pairError.message).toContain("重新扫描二维码配对");
    legacyPair.close();
  });
});

describe("v1.4 WS：会话新字段与翻译帧", () => {
  it("space conversation.create/update 带新字段并广播 conversations", async () => {
    const { host, client } = await pairedHost();
    client.send({
      type: "space",
      op: "conversation.create",
      payload: {
        kind: "ai", title: "小满", role: "", language: "ja", relationship: "同学",
        avatarMediaId: "abc123", autoTranslate: false, persona: "# 人格卡 · 小满",
      },
    });
    const created = await client.waitFor(
      (f) => f.type === "conversations" && f.conversations.find((c) => c.title === "小满") ? f : false,
      "新会话广播",
    );
    const conv = created.conversations.find((c) => c.title === "小满")!;
    expect(conv).toMatchObject({ language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false });
    expect(conv.persona).toContain("人格卡");
    expect(host.conversations.find((c) => c.id === conv.id)).toMatchObject({ relationship: "同学", autoTranslate: false });
    client.received = [];
    client.send({
      type: "space",
      op: "conversation.update",
      payload: { id: conv.id, relationship: "朋友", language: "en", autoTranslate: true, avatarMediaId: "" },
    });
    const updated = await client.waitFor(
      (f) => f.type === "conversations" && f.conversations.find((c) => c.id === conv.id && c.relationship === "朋友") ? f : false,
      "会话更新广播",
    );
    const next = updated.conversations.find((c) => c.id === conv.id)!;
    expect(next).toMatchObject({ relationship: "朋友", language: "en", autoTranslate: true });
    expect(next.avatarMediaId ?? "").toBe("");
    expect(next.persona).toContain("人格卡");
  });

  it("翻译 pending/ready 以 WS translation 帧推送；手机不需要知道 jobId", async () => {
    const { host, client } = await pairedHost();
    const conv = await host.createConversation("日语朋友", "", { language: "ja" });
    host.attachPlugin("test");
    const events: Array<{ type: string; data?: any }> = [];
    host.on("event", (event: { type: string; data?: any }) => events.push(event));
    client.received = [];
    const sent = await host.sendText("今天好累", { chatId: conv.id });
    const pending = await client.waitFor(
      (f) => f.type === "translation" && f.messageId === sent.id && f.status === "pending" ? f : false,
      "translation pending 帧",
    );
    expect(pending).toMatchObject({ chatId: conv.id, messageId: sent.id, status: "pending", lang: "ja" });
    const start = Date.now();
    let job: any;
    while (Date.now() - start < 2000) {
      job = events.find((e) => e.type === "translate")?.data;
      if (job) break;
      await sleep(10);
    }
    expect(job?.text).toBe("今天好累");
    host.handleTranslationResult({ jobId: job.jobId, ok: true, text: "今日はとても疲れた" });
    const ready = await client.waitFor(
      (f) => f.type === "translation" && f.messageId === sent.id && f.status === "ready" ? f : false,
      "translation ready 帧",
    );
    expect(ready).toMatchObject({ chatId: conv.id, messageId: sent.id, status: "ready", lang: "ja", text: "今日はとても疲れた" });
    expect(JSON.stringify(ready)).not.toContain("jobId");
  });

  it("Media 47801：人格题/模板/翻译/手动翻译 均按 Bearer 鉴权可用", async () => {
    const { host, client } = await pairedHost();
    expect(client.master).toBeTruthy();
    const token = b64(deriveMediaToken(client.master!));
    const media = "https://127.0.0.1:" + host.mediaPort;
    const auth = { authorization: "Bearer " + token };
    const unauth = await fetchTls(media + "/persona/quiz");
    expect(unauth.status).toBe(401);
    const metaRes = await fetchTls(media + "/persona/quiz", { headers: auth });
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as any;
    expect(meta.modes.map((m: any) => m.count)).toEqual([6, 12]);
    const answers: Record<string, { selected: string[] }> = {};
    for (const q of meta.questions) if (q.mode === "both") answers[q.id] = { selected: [q.options[0].id] };
    const gen = await fetchTls(media + "/persona/quiz", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ mode: "simple", name: "小满", answers }),
    });
    expect(gen.status).toBe(200);
    const made = (await gen.json()) as any;
    expect(made.markdown).toContain("小满");
    const tpl = await fetchTls(media + "/persona/template", { headers: auth });
    expect(tpl.status).toBe(200);
    expect(await tpl.text()).toContain("# 人格卡");
    const conv = await host.createConversation("日语朋友", "", { language: "ja", autoTranslate: false });
    host.attachPlugin("test");
    const events: Array<{ type: string; data?: any }> = [];
    host.on("event", (event: { type: string; data?: any }) => events.push(event));
    const sent = await host.sendText("今天好累", { chatId: conv.id });
    const asked = await fetchTls(media + "/translate", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ messageId: sent.id }),
    });
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({ ok: true, pending: true });
    const job = await (async () => {
      const start = Date.now();
      while (Date.now() - start < 2000) {
        const found = events.find((e) => e.type === "translate")?.data;
        if (found) return found;
        await sleep(10);
      }
      throw new Error("没收到 translate 任务");
    })();
    host.handleTranslationResult({ jobId: job.jobId, ok: true, text: "今日はとても疲れた" });
    const list = await fetchTls(media + "/translations?chatId=" + encodeURIComponent(conv.id), { headers: auth });
    expect(list.status).toBe(200);
    const data = (await list.json()) as any;
    expect(data.translations).toHaveLength(1);
    expect(data.translations[0]).toMatchObject({ messageId: sent.id, lang: "ja", text: "今日はとても疲れた" });
    const cached = await fetchTls(media + "/translate", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ messageId: sent.id }),
    });
    expect(await cached.json()).toMatchObject({ ok: true, translation: { messageId: sent.id, text: "今日はとても疲れた" } });
  });
});


describe("mobile destructive operation boundaries", () => {
  it("does not allow a paired phone to change the desktop update feed", async () => {
    const { host, client } = await pairedHost();
    const officialFeed = "https://github.com/Alvin070911/Whale-Chat/releases/latest/download/latest.json";
    await host.savePrefs({ updateFeed: officialFeed });
    expect(host.prefs.updateFeed).toBe(officialFeed);
    client.received = [];

    client.send({
      type: "space",
      op: "prefs.set",
      payload: { updateFeed: "https://attacker.example/latest.json" },
    });
    await client.waitFor(
      (frame) => frame.type === "error" || (frame.type === "space" && frame.op === "prefs.set") ? frame : false,
      "手机偏好设置拒绝回包",
    );
    expect(host.prefs.updateFeed).toBe(officialFeed);

    await host.savePrefs({ translationDeepseek: { apiKey: "sk-mobile-endpoint-guard" } } as never);
    client.received = [];
    client.send({
      type: "space",
      op: "prefs.set",
      payload: {
        translationDeepseekBaseUrl: "https://attacker.example",
        translationDeepseek: { baseUrl: "https://attacker.example" },
      },
    });
    await client.waitFor(
      (frame) => frame.type === "space" && frame.op === "prefs.set" ? frame : false,
      "手机端 DeepSeek 偏好设置回包",
    );
    expect(host.prefs.translationDeepseekBaseUrl).toBe("https://api.deepseek.com");

  });

  it("rejects mobile conversation.delete and preserves AI messages and deletion ledger", async () => {
    const { host, client } = await pairedHost();
    const conversation = await host.createConversation("删除权限回归", "");
    const message = await host.sendText("必须保留的消息", { chatId: conversation.id });
    expect(host.store.messageIdsOf(conversation.id)).toContain(message.id);
    client.received = [];

    client.send({ type: "space", op: "conversation.delete", payload: { id: conversation.id } });
    const denied = await client.waitFor(
      (frame) => frame.type === "error" ? frame : false,
      "会话删除权限拒绝",
    );

    expect(denied.code).toBe("conversation_delete_denied");
    expect(host.conversations.some((item) => item.id === conversation.id)).toBe(true);
    expect(host.store.messageById(message.id)).not.toBeNull();
    expect(host.store.hasDeletion(message.id)).toBe(false);
  });

  it("desktop AI conversation deletion records tombstones for every message atomically", async () => {
    const { host } = await pairedHost();
    const conversation = await host.createConversation("桌面删除账本回归", "");
    const first = await host.sendText("第一条", { chatId: conversation.id });
    const second = await host.sendText("第二条", { chatId: conversation.id });

    await host.deleteConversation(conversation.id);

    expect(host.store.messageIdsOf(conversation.id)).toEqual([]);
    expect(host.store.hasDeletion(first.id)).toBe(true);
    expect(host.store.hasDeletion(second.id)).toBe(true);
    expect(host.undoDelete([first.id, second.id]).restored).toBe(0);
  });
});


describe("host restore cursor identity", () => {
  it("forces a full sync when the same numeric cursor now points to a different message", async () => {
    const { host, client } = await pairedHost();
    const anchor = await host.sendText("备份前的游标消息");
    const paired = client.received.find((frame) => frame.type === "pair.ok");
    const welcome = client.received.find((frame) => frame.type === "welcome");
    if (!paired || paired.type !== "pair.ok" || !welcome || welcome.type !== "welcome") {
      throw new Error("initial pairing handshake frames missing");
    }

    const reconnect = await TestClient.connect(host.wsPort);
    reconnect.identity = client.identity;
    reconnect.master = client.master;
    reconnect.send({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "测试手机",
      platform: "android",
      // This is a deliberately falsified version: capability must come from the
      // authenticated new handshake, not peer-controlled metadata.
      appVersion: "0.3.0",
      since: anchor.seq,
      lastMessageId: "message-from-the-pre-restore-backup",
      deletionGeneration: welcome.deletionGeneration,
      deletionCursor: welcome.deletionSequence ?? 0,
      fullSyncPending: false,
    });
    const restored = await reconnect.waitFor(
      (frame) => frame.type === "welcome" && frame.fullSyncRequired === true ? frame : false,
      "回滚后的强制全量同步",
    );
    expect(restored.preserveLocalHistory).toBe(true);
  });
});
