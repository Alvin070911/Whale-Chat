import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { connect, type Socket } from "node:net";
import { createServer } from "node:http";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

import {
  SecureChannel,
  WhaleIdentity,
  WhaleMessage,
  WireFrame,
  b64,
  createClientHelloProof,
  deriveMediaToken,
  deriveSessionSecret,
  unwrapSessionSecret,
  frameFromJson,
  frameToJson,
  fromB64,
  parsePairing,
} from "@whale/protocol";

import { HostService } from "../src/host.js";
import { MediaStorageQuotaExceededError } from "../src/media-server.js";
import { MessageStore } from "../src/store.js";
import { resolvePaths } from "../src/paths.js";
import { fetchTls } from "./tls-test-utils.js";

process.env.WHALE_NO_BRIDGE = "1";

/** 模拟手机端的最小客户端（和 Flutter APK 走同一套字节协议）。 */
class TestClient {
  identity: WhaleIdentity;
  channel: SecureChannel | null = null;
  master: Buffer | null = null;
  deviceId: string | null = null;
  received: WireFrame[] = [];
  private pendingClientNonce: Buffer | null = null;

  private constructor(
    private readonly socket: WebSocket,
    identity: WhaleIdentity,
    readonly peerFingerprint: string,
  ) {
    this.identity = identity;
  }

  static async connect(port: number, identity = WhaleIdentity.generate()): Promise<TestClient> {
    const socket = new WebSocket("wss://127.0.0.1:" + port, { rejectUnauthorized: false, servername: "whalechat.local" });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const tlsSocket = (socket as unknown as { _socket?: TLSSocket })._socket;
    const peerCertificate = tlsSocket?.getPeerCertificate();
    if (!peerCertificate?.raw) throw new Error("WSS handshake did not expose a peer certificate");
    const peerFingerprint = createHash("sha256").update(peerCertificate.raw).digest("hex");
    const client = new TestClient(socket, identity, peerFingerprint);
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
        nonce: body.nonce,
        ciphertext: body.ciphertext,
        tag: body.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
      return;
    }
    const frame = frameFromJson(json);
    if (frame.type === "pair.ok") {
      const nonce = this.pendingClientNonce;
      if (!nonce || frame.clientNonce !== b64(nonce)) throw new Error("pair handshake nonce mismatch");
      this.deviceId = frame.deviceId;
      this.master = deriveSessionSecret(this.identity, fromB64(frame.serverPublicKey));
      const sessionKey = unwrapSessionSecret(this.master, nonce, {
        nonce: frame.nonce,
        ciphertext: frame.ciphertext,
        tag: frame.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
    }
    this.received.push(frame);
  }

  sendPlain(frame: WireFrame, nonceOverride?: Buffer): void {
    if (frame.type === "hello" || frame.type === "pair.request") {
      const nonce = nonceOverride ?? randomBytes(32);
      this.pendingClientNonce = nonce;
      this.channel = null;
      const withNonce = frame.type === "hello"
        ? {
            ...frame,
            clientNonce: b64(nonce),
            proof: b64(this.master
              ? createClientHelloProof(this.master, frame.deviceId, nonce)
              : randomBytes(32)),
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

  async pair(
    code: string,
    name = "测试手机",
    appVersion = "0.3.0",
    completeInitialSync = true,
  ): Promise<void> {
    const payload = parsePairing(code);
    this.sendPlain({
      type: "pair.request",
      token: payload.token,
      deviceName: name,
      devicePublicKey: this.identity.publicKeyBase64,
      appVersion,
    });
    const welcome = await this.waitFor("welcome");
    if (completeInitialSync && welcome.type === "welcome") {
      await this.completeInitialSync(welcome);
    }
  }

  async completeInitialSync(welcome: Extract<WireFrame, { type: "welcome" }>): Promise<void> {
    if (!welcome.fullSyncRequired) return;
    const pages = await this.waitForSnapshotPages();
    const snapshot = pages[pages.length - 1]!;
    this.send({
      type: "deletion.snapshot.ack",
      snapshotId: snapshot.snapshotId,
      generation: snapshot.generation,
      through: snapshot.through,
    });
    const snapshotAckPongStart = this.received.length;
    this.send({ type: "ping" });
    await this.waitForNext("pong", snapshotAckPongStart);
    let cursor = 0;
    while (true) {
      const start = this.received.length;
      this.send({ type: "sync.req", after: cursor, limit: 500 });
      const page = await this.waitForNext("sync.res", start);
      if (page.type !== "sync.res") throw new Error("initial full sync page missing");
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    const ackStart = this.received.length;
    this.send({ type: "sync.complete", generation: snapshot.generation, cursor: welcome.cursor });
    const ack = await this.waitForNext("sync.complete.ack", ackStart);
    if (ack.type !== "sync.complete.ack") throw new Error("initial full sync ACK missing");
  }

  async waitFor(type: string, timeoutMs = 4000): Promise<WireFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((frame) => frame.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到帧: " + type + "，收到 " + this.received.map((f) => f.type).join(","));
  }

  async waitForNext(type: string, afterIndex: number, timeoutMs = 4000): Promise<WireFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.slice(afterIndex).find((frame) => frame.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到新帧: " + type + "，收到 " + this.received.map((f) => f.type).join(","));
  }

  async waitForSnapshotPages(afterIndex = 0): Promise<Array<Extract<WireFrame, { type: "deletion.snapshot" }>>> {
    const first = await this.waitForNext("deletion.snapshot", afterIndex);
    if (first.type !== "deletion.snapshot") throw new Error("deletion snapshot frame missing");
    const result = [first];
    while (result.length < first.pages) {
      const previous = result[result.length - 1]!;
      const next = await this.waitForNext("deletion.snapshot", this.received.indexOf(previous) + 1);
      if (next.type !== "deletion.snapshot") throw new Error("deletion snapshot page type mismatch");
      if (next.snapshotId !== first.snapshotId || next.pages !== first.pages ||
          next.generation !== first.generation || next.through !== first.through) {
        throw new Error("deletion snapshot pages do not belong to one snapshot");
      }
      result.push(next);
    }
    return result;
  }

  async acknowledgeDeletionSnapshot(afterIndex: number): Promise<void> {
    const pages = await this.waitForSnapshotPages(afterIndex);
    const snapshot = pages[pages.length - 1]!;
    this.send({
      type: "deletion.snapshot.ack",
      snapshotId: snapshot.snapshotId,
      generation: snapshot.generation,
      through: snapshot.through,
    });
    const pongStart = this.received.length;
    this.send({ type: "ping" });
    await this.waitForNext("pong", pongStart);
  }

  take(type: string): WireFrame[] {
    return this.received.filter((frame) => frame.type === type);
  }

  async waitClosed(timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.socket.readyState === WebSocket.CLOSED) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("WebSocket 未按预期关闭");
  }

  close(): void {
    this.socket.close();
  }
}

async function waitForMessage(client: TestClient, id: string): Promise<WireFrame> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const found = client.take("msg").find((frame) => frame.type === "msg" && frame.message.id === id);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等不到消息回显: " + id);
}

describe("MessageStore 删除墓碑", () => {
  it("保留超过 500 条离线删除记录，并支持撤销", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletions-"));
    const dbPath = path.join(dir, "messages.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      for (let index = 0; index < 650; index += 1) {
        store.recordDeletion("deleted-" + index);
      }
      const ids = store.deletedMessageIds();
      expect(ids).toHaveLength(650);
      expect(ids).toContain("deleted-0");
      expect(ids).toContain("deleted-649");
      store.forgetDeletion("deleted-649");
      expect(store.deletedMessageIds()).toHaveLength(649);
      expect(store.deletedMessageIds()).not.toContain("deleted-649");
      store.close();
      const reopened = MessageStore.open(dbPath);
      expect(reopened.deletedMessageIds()).toHaveLength(649);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

  it("删除 ACK 清理传输墓碑后仍保留永久 ID 墓碑，阻止迟到重发复活", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-ledger-"));
    const dbPath = path.join(dir, "messages.sqlite");
    const peer = { deviceId: "device-a", name: "设备 A", publicKeyBase64: "test-key", pairedAt: Date.now() };
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer);
      store.recordDeletion("stale-message-id");
      expect(store.deletedMessageIds("device-a")).toEqual(["stale-message-id"]);
      store.acknowledgeDeletions("device-a", ["stale-message-id"]);
      expect(store.deletedMessageIds("device-a")).toEqual([]);
      // A device paired later must still receive the old deletion, even after all
      // currently paired devices have ACKed and the delivery tombstone is collected.
      expect(store.allDeletedMessageIds()).toEqual(["stale-message-id"]);
      expect(store.hasDeletion("stale-message-id")).toBe(true);
      store.close();

      const reopened = MessageStore.open(dbPath);
      expect(reopened.hasDeletion("stale-message-id")).toBe(true);
      reopened.forgetDeletion("stale-message-id");
      expect(reopened.hasDeletion("stale-message-id")).toBe(false);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("消息删除和撤销在数据库中原子更新消息行与删除墓碑", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-atomic-delete-"));
    const dbPath = path.join(dir, "messages.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      const message: WhaleMessage = {
        id: "atomic-message",
        chatId: "chat",
        sender: "pc",
        ts: Date.now(),
        seq: 1,
        status: "sent",
        payload: { type: "text", text: "atomic" },
      };
      store.insert(message);
      store.deleteAndRecordDeletion(message.id);
      expect(store.messageById(message.id)).toBeNull();
      expect(store.hasDeletion(message.id)).toBe(true);
      expect(store.deletedMessageIds()).toContain(message.id);

      const restored = { ...message, seq: 2 };
      store.restoreDeletedMessage(restored);
      expect(store.messageById(message.id)?.seq).toBe(2);
      expect(store.hasDeletion(message.id)).toBe(false);
      expect(store.deletedMessageIds()).not.toContain(message.id);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

describe("MessageStore 持久化同步游标", () => {
  it("删除墓碑按配对设备分别确认，离线设备不会漏收删除记录", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletions-"));
    const dbPath = path.join(dir, "messages.sqlite");
    const peer = (deviceId: string) => ({
      deviceId, name: deviceId, publicKeyBase64: "test-key", pairedAt: Date.now(),
    });
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("device-a"));
      store.savePeer(peer("device-b"));
      const ids = Array.from({ length: 650 }, (_, index) => "deleted-" + index);
      ids.forEach((id) => store.recordDeletion(id));

      expect(store.deletedMessageIds("device-a")).toHaveLength(650);
      expect(store.deletedMessageIds("device-b")).toHaveLength(650);

      // Acknowledging on one phone must not clear tombstones for the offline phone.
      store.acknowledgeDeletions("device-a", ids.slice(0, 600));
      expect(store.deletedMessageIds("device-a")).toHaveLength(50);
      expect(store.deletedMessageIds("device-b")).toHaveLength(650);

      // A newly paired device also starts with every retained tombstone pending.
      store.savePeer(peer("device-c"));
      expect(store.deletedMessageIds("device-c")).toHaveLength(650);
      store.close();

      const reopened = MessageStore.open(dbPath);
      expect(reopened.deletedMessageIds("device-a")).toHaveLength(50);
      expect(reopened.deletedMessageIds("device-b")).toHaveLength(650);
      reopened.acknowledgeDeletions("device-b", ids);
      expect(reopened.deletedMessageIds("device-b")).toHaveLength(0);
      expect(reopened.deletedMessageIds("device-a")).toHaveLength(50);
      // device-c has not acknowledged yet, so the tombstones must remain.
      expect(reopened.deletedMessageIds("device-c")).toHaveLength(650);
      reopened.acknowledgeDeletions("device-c", ids);
      expect(reopened.deletedMessageIds("device-a")).toHaveLength(50);
      reopened.acknowledgeDeletions("device-a", ids.slice(600));
      expect(reopened.deletedMessageIds()).toHaveLength(0);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("删除最高序号消息并重启后，下一条消息仍使用更大的序号", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-sequence-"));
    const dbPath = path.join(dir, "messages.sqlite");
    const makeMessage = (id: string, seq: number): WhaleMessage => ({
      id, chatId: "chat", sender: "pc", ts: Date.now(), seq, status: "sent",
      payload: { type: "text", text: id },
    });
    try {
      const first = MessageStore.open(dbPath);
      first.insert(makeMessage("seq-1", first.nextSeq()));
      first.insert(makeMessage("seq-2", first.nextSeq()));
      expect(first.maxSeq()).toBe(2);
      first.delete("seq-2");
      expect(first.maxSeq()).toBe(2);
      first.close();

      const restarted = MessageStore.open(dbPath);
      expect(restarted.maxSeq()).toBe(2);
      const nextSeq = restarted.nextSeq();
      expect(nextSeq).toBe(3);
      restarted.insert(makeMessage("seq-3", nextSeq));
      expect(restarted.after(2).map((message) => message.id)).toEqual(["seq-3"]);
      restarted.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("host-node 与手机端协议互通", () => {
  let host: HostService;
  let dir: string;

  const newClient = (): Promise<TestClient> => TestClient.connect(host.wsPort);

  const pairNew = async (
    name = "测试手机",
    appVersion = "0.3.0",
    completeInitialSync = true,
  ): Promise<TestClient> => {
    host.beginPairing();
    const client = await newClient();
    await client.pair(host.pairingCode!, name, appVersion, completeInitialSync);
    return client;
  };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "whale-host-"));
    process.env.WHALE_WS_PORT = "0";
    process.env.WHALE_MEDIA_PORT = "0";
    process.env.WHALE_API_PORT = "0";
    host = new HostService(resolvePaths(dir));
    host.init();
    await host.start();
    expect(host.state).toBe("running");
  });

  afterAll(async () => {
    await host.stop();
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("配对二维码固定 WSS 证书指纹，媒体端使用相同 TLS 证书", async () => {
    host.beginPairing();
    const payload = parsePairing(host.pairingCode!);
    expect(payload.tlsCertSha256Fingerprint).toBe(host.tlsCertSha256Fingerprint);
    const client = await newClient();
    expect(client.peerFingerprint).toBe(payload.tlsCertSha256Fingerprint);
    const media = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/ping", {}, payload.tlsCertSha256Fingerprint);
    expect(media.status).toBe(200);
    expect(await media.text()).toBe("whalechat-media");
    await expect(fetch("http://127.0.0.1:" + host.wsPort, {
      signal: AbortSignal.timeout(1000),
    })).rejects.toBeTruthy();
    await expect(fetch("http://127.0.0.1:" + host.mediaPort + "/ping", {
      signal: AbortSignal.timeout(1000),
    })).rejects.toBeTruthy();
    await expect(fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/ping",
      {},
      "00".repeat(32),
    )).rejects.toThrow(/fingerprint mismatch/);
    client.close();
  });

  it("配对成功并下发 welcome 与会话列表", async () => {
    host.beginPairing();
    const client = await newClient();
    await client.pair(host.pairingCode!);
    expect(host.phoneOnline).toBe(true);
    expect(client.master).toBeTruthy();
    expect(host.mediaToken).toBe(b64(deriveMediaToken(client.master!)));
    const conversations = await client.waitFor("conversations");
    expect(conversations.type === "conversations" && conversations.conversations.length).toBeGreaterThanOrEqual(2);
    client.close();
  });

  it("每次已配对 WebSocket 重连都会换新 AES-GCM 会话密钥", async () => {
    const client = await pairNew("会话密钥轮换手机", "2.0.0");
    const previousChannel = client.channel;
    if (!previousChannel || !client.deviceId) throw new Error("pairing did not establish a secure channel");
    const previousFirstFrame = previousChannel.seal(frameToJson({ type: "ping" }));
    const reconnected = await TestClient.connect(host.wsPort, client.identity);
    reconnected.master = client.master;
    reconnected.sendPlain({
      type: "hello",
      deviceId: client.deviceId,
      deviceName: "会话密钥轮换手机",
      platform: "android",
      appVersion: "2.0.0",
      since: 0,
    });
    const reconnectedWelcome = await reconnected.waitFor("welcome");
    if (reconnectedWelcome.type === "welcome") await reconnected.completeInitialSync(reconnectedWelcome);

    const nextChannel = reconnected.channel;
    if (!nextChannel) throw new Error("reconnect did not establish a secure channel");
    const nextFirstFrame = nextChannel.seal(frameToJson({ type: "ping" }));
    expect(nextChannel).not.toBe(previousChannel);
    expect(nextFirstFrame.c).toBe(previousFirstFrame.c);
    expect(nextFirstFrame.e).not.toBe(previousFirstFrame.e);
    expect(nextFirstFrame.m).not.toBe(previousFirstFrame.m);

    const beforePing = reconnected.received.length;
    reconnected.send({ type: "ping" });
    await reconnected.waitForNext("pong", beforePing);
    reconnected.close();
    client.close();
  });

  it("拒绝重放已成功使用过的客户端握手随机数", async () => {
    const paired = await pairNew("重放防护手机", "2.0.0");
    if (!paired.deviceId || !paired.master) throw new Error("paired device credentials missing");
    const nonce = randomBytes(32);
    const hello: WireFrame = {
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "重放防护手机",
      platform: "android",
      appVersion: "2.0.0",
      since: 0,
    };
    const first = await TestClient.connect(host.wsPort, paired.identity);
    first.master = paired.master;
    first.sendPlain(hello, nonce);
    await first.waitFor("welcome");

    const replay = await TestClient.connect(host.wsPort, paired.identity);
    replay.master = paired.master;
    replay.sendPlain(hello, nonce);
    const denied = await replay.waitFor("error");
    expect(denied.type).toBe("error");
    if (denied.type === "error") expect(denied.code).toBe("replay");
    expect(host.phoneOnline).toBe(true);

    replay.close();
    first.close();
    paired.close();
  });

  it("拒绝仅伪造已配对设备 ID、但没有长期密钥证明的重连", async () => {
    const paired = await pairNew("已配对设备");
    if (!paired.deviceId) throw new Error("paired device ID missing");
    const attacker = await newClient();
    attacker.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "伪造设备",
      platform: "android",
      appVersion: "2.0.0",
      since: 0,
    });
    const denied = await attacker.waitFor("error");
    expect(denied.type).toBe("error");
    if (denied.type === "error") expect(denied.code).toBe("unauthorized");
    expect(host.phoneOnline).toBe(true);
    attacker.close();
    paired.close();
  });

  it("authenticated handshakes require the deletion barrier regardless of peer appVersion", async () => {
    const lowReported = await pairNew("伪报旧版本手机", "0.2.0", false);
    const welcome = lowReported.take("welcome").find((frame) => frame.type === "welcome");
    const snapshot = lowReported.take("deletion.snapshot").find((frame) => frame.type === "deletion.snapshot");
    expect(welcome?.type === "welcome" && welcome.fullSyncRequired).toBe(true);
    expect(snapshot?.type).toBe("deletion.snapshot");
    const blocked: WhaleMessage = {
      id: "p0-blocked-low-version-claim", chatId: "chat", sender: "mobile", ts: Date.now(), seq: 0,
      status: "sending", payload: { type: "text", text: "低版本号不能跳过屏障" },
    };
    const start = lowReported.received.length;
    lowReported.send({ type: "msg", message: blocked });
    const denied = await lowReported.waitForNext("error", start);
    expect(denied.type === "error" && denied.code).toBe("deletion_sync_required");
    expect(host.store.messageById(blocked.id)).toBeNull();
    lowReported.close();
  });

  it("all authenticated new-handshake devices receive realtime deletion frames regardless of appVersion", async () => {
    const modern = await pairNew("新版本手机", "2.0.0");
    const lowReported = await pairNew("伪报旧版本手机", "0.2.0");
    const message = await host.sendText("用于验证删除帧不受自报版本影响");
    host.deleteMessage(message.id);
    const first = await modern.waitFor("delete");
    const second = await lowReported.waitFor("delete");
    expect(first.type === "delete" && first.messageId).toBe(message.id);
    expect(second.type === "delete" && second.messageId).toBe(message.id);
    modern.close();
    lowReported.close();
  });

  it("手机发消息：主机加密回显 + ack，并落库", async () => {
    const client = await pairNew();
    const message: WhaleMessage = {
      id: "m_test_1",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "你好呀" },
    };
    client.send({ type: "msg", message });
    const echo = await waitForMessage(client, "m_test_1");
    expect(echo.type === "msg" && echo.message.seq).toBeGreaterThan(0);
    expect(echo.type === "msg" && echo.message.status).toBe("delivered");
    const ack = await client.waitFor("ack");
    expect(ack.type === "ack" && ack.messageId).toBe("m_test_1");
    expect(host.messages.some((m) => m.id === "m_test_1")).toBe(true);
    client.close();
  });

  it("手机只能编辑自己发送的消息，不能修改另一台设备或电脑的消息", async () => {
    const sender = await pairNew("消息发送设备");
    const other = await pairNew("另一台设备");
    const message: WhaleMessage = {
      id: "m_edit_owner_guard",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "原始正文" },
    };
    sender.send({ type: "msg", message });
    await waitForMessage(sender, message.id);
    expect(host.store.messageById(message.id)?.senderId).toBeTruthy();

    other.send({ type: "space", op: "message.edit", payload: { id: message.id, text: "越权修改" } });
    const denied = await other.waitFor("error");
    expect(denied.type === "error" && denied.code).toBe("message_edit_denied");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((host.store.messageById(message.id)?.payload as { text?: string } | undefined)?.text).toBe("原始正文");
    expect(sender.take("error")).toHaveLength(0);

    sender.send({ type: "space", op: "message.edit", payload: { id: message.id, text: "本人修改" } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((host.store.messageById(message.id)?.payload as { text?: string } | undefined)?.text).toBe("本人修改");

    const pcMessage = await host.sendText("电脑发送的消息");
    sender.send({ type: "space", op: "message.edit", payload: { id: pcMessage.id, text: "冒充电脑修改" } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((host.store.messageById(pcMessage.id)?.payload as { text?: string } | undefined)?.text).toBe("电脑发送的消息");

    sender.close();
    other.close();
  });

  it("手机不能删除另一台手机的消息，同时保留删除电脑消息的既有行为", async () => {
    const sender = await pairNew("消息所有者设备");
    const other = await pairNew("删除请求设备");
    const message: WhaleMessage = {
      id: "m_delete_owner_guard",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "只能由发送设备删除" },
    };
    sender.send({ type: "msg", message });
    await waitForMessage(sender, message.id);

    const beforeDenied = other.received.length;
    other.send({ type: "delete", messageId: message.id, chatId: message.chatId });
    const denied = await other.waitForNext("error", beforeDenied);
    expect(denied.type === "error" && denied.code).toBe("message_delete_denied");
    expect(host.store.messageById(message.id)).not.toBeNull();
    expect(host.store.hasDeletion(message.id)).toBe(false);

    const pcMessage = await host.sendText("电脑消息仍可由手机删除");
    const senderBeforePcDelete = sender.received.length;
    const otherBeforePcDelete = other.received.length;
    other.send({ type: "delete", messageId: pcMessage.id, chatId: pcMessage.chatId });
    await sender.waitForNext("delete", senderBeforePcDelete);
    await other.waitForNext("delete", otherBeforePcDelete);
    await Promise.all([
      sender.acknowledgeDeletionSnapshot(senderBeforePcDelete),
      other.acknowledgeDeletionSnapshot(otherBeforePcDelete),
    ]);
    expect(host.store.messageById(pcMessage.id)).toBeNull();
    expect(host.store.hasDeletion(pcMessage.id)).toBe(true);

    const senderBeforeOwnDelete = sender.received.length;
    const otherBeforeOwnDelete = other.received.length;
    sender.send({ type: "delete", messageId: message.id, chatId: message.chatId });
    await other.waitForNext("delete", otherBeforeOwnDelete);
    await Promise.all([
      sender.acknowledgeDeletionSnapshot(senderBeforeOwnDelete),
      other.acknowledgeDeletionSnapshot(otherBeforeOwnDelete),
    ]);
    expect(host.store.messageById(message.id)).toBeNull();
    expect(host.store.hasDeletion(message.id)).toBe(true);

    // A repeated delete for an existing tombstone is harmless and does not create
    // a second deletion event or grant another device undo ownership.
    const before = host.store.deletionLedgerState().currentSequence;
    sender.send({ type: "delete", messageId: message.id, chatId: message.chatId });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host.store.deletionLedgerState().currentSequence).toBe(before);

    const beforeUnknown = other.received.length;
    other.send({ type: "delete", messageId: "m_unknown_delete_target", chatId: "chat" });
    const unknownDenied = await other.waitForNext("error", beforeUnknown);
    expect(unknownDenied.type === "error" && unknownDenied.code).toBe("message_delete_not_found");
    expect(host.store.hasDeletion("m_unknown_delete_target")).toBe(false);

    sender.close();
    other.close();
  });

  it("手机只能撤销自己发起的删除，拒绝其他设备的撤销请求", async () => {
    const owner = await pairNew("删除发起设备");
    const other = await pairNew("其他配对设备");
    const message = await host.sendText("撤销权限隔离测试");

    const ownerDeleteStart = owner.received.length;
    const otherDeleteStart = other.received.length;
    owner.send({ type: "delete", messageId: message.id, chatId: message.chatId });
    await other.waitForNext("delete", otherDeleteStart);
    expect(host.store.messageById(message.id)).toBeNull();
    await Promise.all([
      owner.acknowledgeDeletionSnapshot(ownerDeleteStart),
      other.acknowledgeDeletionSnapshot(otherDeleteStart),
    ]);

    other.send({ type: "space", op: "message.undo", payload: { ids: [message.id] } });
    const denied = await other.waitFor("error");
    expect(denied.type === "error" && denied.code).toBe("message_undo_denied");
    expect(host.store.messageById(message.id)).toBeNull();

    owner.send({ type: "space", op: "message.undo", payload: { ids: [message.id] } });
    const restored = await owner.waitFor("space");
    expect(restored.type === "space" && restored.op === "message.undo").toBe(true);
    expect(host.store.messageById(message.id)).not.toBeNull();

    owner.close();
    other.close();
  });

  it("sync.res 只返回给发起同步请求的设备，welcome 也不串发给已连接设备", async () => {
    const first = await pairNew("设备一");
    // Remember the response count from this client's own initial full sync; only
    // an increase would indicate that another device's request was broadcast here.
    const firstSyncResponseCount = first.take("sync.res").length;
    const firstWelcomeCount = first.take("welcome").length;
    const firstPongCount = first.take("pong").length;
    const second = await pairNew("设备二");
    expect(first.take("welcome")).toHaveLength(firstWelcomeCount);

    const message = await host.sendText("仅用于同步响应隔离");
    const syncStart = second.received.length;
    second.send({ type: "sync.req", after: message.seq - 1, limit: 100 });
    const response = await second.waitForNext("sync.res", syncStart);
    expect(response.type === "sync.res" && response.messages.some((item) => item.id === message.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(first.take("sync.res")).toHaveLength(firstSyncResponseCount);

    const secondPongStart = second.received.length;
    second.send({ type: "ping" });
    await second.waitForNext("pong", secondPongStart);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(first.take("pong")).toHaveLength(firstPongCount);

    first.close();
    second.close();
  });

  it("配对设备不能通过明文操作帧绕过加密通道", async () => {
    const client = await pairNew("加密通道测试设备");
    const message = await host.sendText("不可被明文修改");
    client.sendPlain({ type: "space", op: "message.edit", payload: { id: message.id, text: "明文越权" } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((host.store.messageById(message.id)?.payload as { text?: string } | undefined)?.text).toBe("不可被明文修改");
    client.close();
  });

  it("编辑消息会分配新同步序号，离线设备可以按游标拉取编辑后的正文", async () => {
    const message = await host.sendText("编辑前的正文");
    const updated = host.editMessage(message.id, "编辑后的正文");
    expect(updated).not.toBeNull();
    expect(updated!.seq).toBeGreaterThan(message.seq);
    expect((updated!.payload as { text?: string }).text).toBe("编辑后的正文");
    const synced = host.store.after(message.seq).find((item) => item.id === message.id);
    expect(synced?.seq).toBe(updated!.seq);
    expect((synced?.payload as { text?: string } | undefined)?.text).toBe("编辑后的正文");
  });

  it("消息删除发生在异步媒体增强期间时，不会被迟到的消息重新插入", async () => {
    const client = await pairNew("异步删除竞态设备", "2.0.0");
    if (!client.deviceId) throw new Error("paired device ID missing");
    const service = host as unknown as {
      onIncomingMessage: (message: WhaleMessage, deviceId?: string) => Promise<void>;
      enrichPayloads: (payload: WhaleMessage["payload"]) => Promise<WhaleMessage["payload"][]>;
    };
    const original = service.enrichPayloads;
    let release!: (payloads: WhaleMessage["payload"][]) => void;
    service.enrichPayloads = () => new Promise((resolve) => { release = resolve; });
    const message: WhaleMessage = {
      id: "m_deleted_during_enrichment",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "并发删除测试" },
    };
    try {
      const pending = service.onIncomingMessage(message, client.deviceId);
      await Promise.resolve();
      host.deleteMessage(message.id);
      release([message.payload]);
      await pending;
      expect(host.store.messageById(message.id)).toBeNull();
      expect(host.store.hasDeletion(message.id)).toBe(true);
    } finally {
      service.enrichPayloads = original;
      client.close();
    }
  });

  it("设备撤销配对后，异步媒体增强中的旧消息不能再写入数据库", async () => {
    const client = await pairNew("撤销竞态设备", "2.0.0");
    if (!client.deviceId) throw new Error("paired device ID missing");
    const deviceId = client.deviceId;
    const service = host as unknown as {
      onIncomingMessage: (message: WhaleMessage, deviceId?: string) => Promise<void>;
      enrichPayloads: (payload: WhaleMessage["payload"]) => Promise<WhaleMessage["payload"][]>;
    };
    const original = service.enrichPayloads;
    let release!: (payloads: WhaleMessage["payload"][]) => void;
    service.enrichPayloads = () => new Promise((resolve) => { release = resolve; });
    const message: WhaleMessage = {
      id: "m_revoked_during_enrichment",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "撤销配对竞态测试" },
    };
    try {
      const pending = service.onIncomingMessage(message, deviceId);
      await Promise.resolve();
      await host.unpair(deviceId);
      release([message.payload]);
      await pending;
      expect(host.store.findPeer(deviceId)).toBeNull();
      expect(host.store.messageById(message.id)).toBeNull();
      expect(host.store.hasDeletion(message.id)).toBe(false);
    } finally {
      service.enrichPayloads = original;
      client.close();
    }
  });

  it("编辑后删除再撤销，恢复的是最新编辑版本且获得新序号", async () => {
    const message = await host.sendText("原始版本");
    const edited = host.editMessage(message.id, "最后编辑版本");
    expect(edited).not.toBeNull();
    host.deleteMessage(message.id);
    expect(host.store.messageById(message.id)).toBeNull();

    const restoredResult = host.undoDelete([message.id]);
    expect(restoredResult.restored).toBe(1);
    const restored = host.store.messageById(message.id);
    expect(restored).not.toBeNull();
    expect(restored!.seq).toBeGreaterThan(edited!.seq);
    expect((restored!.payload as { text?: string }).text).toBe("最后编辑版本");

    host.deleteMessage(message.id);
    expect(host.store.messageById(message.id)).toBeNull();
    expect(host.store.hasDeletion(message.id)).toBe(true);
  });

  it("同步响应之后发生的删除按 WebSocket 顺序应用，设备最终保持删除状态", async () => {
    const client = await pairNew("同步删除竞态设备");
    const message = await host.sendText("同步期间将被删除");
    const syncStart = client.received.length;
    client.send({ type: "sync.req", after: message.seq - 1, limit: 100 });
    const response = await client.waitForNext("sync.res", syncStart);
    expect(response.type === "sync.res" && response.messages.some((item) => item.id === message.id)).toBe(true);

    const deleteStart = client.received.length;
    host.deleteMessage(message.id);
    await client.waitForNext("delete", deleteStart);
    const syncIndex = client.received.findIndex((frame) => frame.type === "sync.res");
    const deleteIndex = client.received.findIndex((frame) => frame.type === "delete" && frame.messageId === message.id);
    expect(syncIndex).toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeGreaterThan(syncIndex);
    expect(host.store.messageById(message.id)).toBeNull();
    client.close();
  });

  it("并发编辑、删除、撤销压力测试：多条消息反复变更后状态与序号保持一致", async () => {
    const messages = await Promise.all(
      Array.from({ length: 32 }, (_, index) => host.sendText("并发压力消息 " + index)),
    );

    // Run each database mutation phase concurrently across all messages. This
    // exercises overlapping SQLite transactions without relying on timing luck.
    const edited = await Promise.all(messages.map((message, index) =>
      Promise.resolve().then(() => host.editMessage(message.id, "编辑版本一-" + index)),
    ));
    expect(edited.every(Boolean)).toBe(true);

    await Promise.all(messages.map((message) =>
      Promise.resolve().then(() => host.deleteMessage(message.id)),
    ));
    expect(messages.every((message) => host.store.messageById(message.id) === null)).toBe(true);

    const firstUndo = await Promise.all(messages.map((message) =>
      Promise.resolve().then(() => host.undoDelete([message.id])),
    ));
    expect(firstUndo.every((result) => result.restored === 1 && !result.denied)).toBe(true);

    await Promise.all(messages.map((message, index) =>
      Promise.resolve().then(() => host.editMessage(message.id, "最终版本-" + index)),
    ));
    await Promise.all(messages.map((message) =>
      Promise.resolve().then(() => host.deleteMessage(message.id)),
    ));
    const secondUndo = await Promise.all(messages.map((message) =>
      Promise.resolve().then(() => host.undoDelete([message.id])),
    ));
    expect(secondUndo.every((result) => result.restored === 1 && !result.denied)).toBe(true);

    const restored = messages.map((message, index) => host.store.messageById(message.id));
    expect(restored.every((message, index) =>
      message !== null &&
      message.seq > messages[index]!.seq &&
      (message.payload as { text?: string }).text === "最终版本-" + index &&
      !host.store.hasDeletion(message.id),
    )).toBe(true);

    const seqs = restored.map((message) => message!.seq);
    expect(new Set(seqs).size).toBe(messages.length);
    expect(seqs.every((seq) => seq > 0 && seq <= host.cursor)).toBe(true);
  });

  it("Android 协议客户端离线期间发生删除，使用原身份重连后收到删除快照并 ACK", async () => {
    const original = await pairNew("离线重连测试手机", "2.0.0", false);
    const paired = original.take("pair.ok").find((frame) => frame.type === "pair.ok");
    expect(paired?.type).toBe("pair.ok");
    if (!paired || paired.type !== "pair.ok") throw new Error("配对响应缺少设备身份");
    const initialSnapshot = await original.waitFor("deletion.snapshot");
    if (initialSnapshot.type !== "deletion.snapshot") throw new Error("初始删除快照缺失");
    original.send({
      type: "deletion.snapshot.ack",
      snapshotId: initialSnapshot.snapshotId,
      generation: initialSnapshot.generation,
      through: initialSnapshot.through,
    });
    const initialSyncStart = original.received.length;
    original.send({ type: "sync.req", after: 0, limit: 100 });
    const initialSync = await original.waitForNext("sync.res", initialSyncStart);
    if (initialSync.type !== "sync.res") throw new Error("初始历史同步缺失");
    const initialWelcome = original.received.find((frame) => frame.type === "welcome");
    if (!initialWelcome || initialWelcome.type !== "welcome") throw new Error("初始 welcome 缺失");
    const initialCompleteStart = original.received.length;
    original.send({
      type: "sync.complete",
      generation: initialSnapshot.generation,
      cursor: initialWelcome.cursor,
    });
    await original.waitForNext("sync.complete.ack", initialCompleteStart);

    const message = await host.sendText("手机离线期间将被删除");
    const previousCursor = message.seq - 1;
    const previousMessageId = host.store.messageIdAtSeq(previousCursor);
    original.close();
    await new Promise((resolve) => setTimeout(resolve, 80));

    host.deleteMessage(message.id);
    expect(host.store.messageById(message.id)).toBeNull();
    expect(host.store.hasDeletion(message.id)).toBe(true);

    const resumed = await newClient();
    const resumedFrameStart = resumed.received.length;
    resumed.identity = original.identity;
    resumed.master = deriveSessionSecret(resumed.identity, fromB64(host.publicKeyBase64));
    resumed.channel = SecureChannel.forClient(resumed.master);
    resumed.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "离线重连测试手机",
      platform: "android",
      appVersion: "2.0.0",
      since: previousCursor,
      lastMessageId: previousMessageId ?? undefined,
      deletionGeneration: initialSnapshot.generation,
      deletionCursor: initialSnapshot.through,
      fullSyncPending: false,
    });
    const resumedWelcome = await resumed.waitFor("welcome");
    expect(resumedWelcome.type === "welcome" && resumedWelcome.fullSyncRequired).toBe(false);

    const snapshotPages = await resumed.waitForSnapshotPages(resumedFrameStart);
    const snapshot = snapshotPages[snapshotPages.length - 1]!;
    expect(snapshotPages.some((page) => page.ids.includes(message.id))).toBe(true);
    resumed.send({
      type: "deletion.snapshot.ack",
      snapshotId: snapshot.snapshotId,
      generation: snapshot.generation,
      through: snapshot.through,
    });
    const snapshotPongStart = resumed.received.length;
    resumed.send({ type: "ping" });
    await resumed.waitForNext("pong", snapshotPongStart);
    expect(host.store.deletedMessageIds(paired.deviceId)).not.toContain(message.id);

    const syncStart = resumed.received.length;
    resumed.send({ type: "sync.req", after: previousCursor, limit: 100 });
    const sync = await resumed.waitForNext("sync.res", syncStart);
    expect(sync.type === "sync.res" && sync.messages.some((item) => item.id === message.id)).toBe(false);
    expect(host.store.hasDeletion(message.id)).toBe(true);
    resumed.close();
  });

  it("0.4 客户端必须提交完整的多页删除快照后才能发送普通消息", async () => {
    // Force a two-page snapshot and ensure the ACK is only accepted after both pages.
    for (let index = 0; index < 501; index += 1) host.store.recordDeletion("snapshot-page-" + index);
    const client = await pairNew("删除同步屏障设备", "0.4.0", false);
    try {
      const snapshotPages = await client.waitForSnapshotPages();
      expect(snapshotPages.length).toBeGreaterThan(1);
      const firstPage = snapshotPages[0]!;
      const snapshot = snapshotPages[snapshotPages.length - 1]!;
      expect(firstPage.page).toBe(0);
      expect(snapshot.page).toBe(snapshotPages.length - 1);
      expect(snapshot.pages).toBe(snapshotPages.length);
      expect(firstPage.generation).toBe(host.store.deletionLedgerState().generation);
      expect(new Set(snapshotPages.flatMap((page) => page.ids)).size).toBeGreaterThanOrEqual(501);

      const rejectedMessage: WhaleMessage = {
        id: "p0-blocked-before-deletion-ack",
        chatId: "chat",
        sender: "mobile",
        ts: Date.now(),
        seq: 0,
        status: "sending",
        payload: { type: "text", text: "不能越过删除同步屏障" },
      };
      const rejectedStart = client.received.length;
      client.send({ type: "msg", message: rejectedMessage });
      const rejected = await client.waitForNext("error", rejectedStart);
      expect(rejected.type === "error" && rejected.code).toBe("deletion_sync_required");
      expect(host.store.messageById(rejectedMessage.id)).toBeNull();

      client.send({
        type: "deletion.snapshot.ack",
        snapshotId: snapshot.snapshotId,
        generation: snapshot.generation,
        through: snapshot.through,
      });
      const welcome = client.take("welcome").find((frame) => frame.type === "welcome");
      if (!welcome || welcome.type !== "welcome") throw new Error("full sync welcome missing");
      let after = 0;
      while (true) {
        const start = client.received.length;
        client.send({ type: "sync.req", after, limit: 200 });
        const response = await client.waitForNext("sync.res", start);
        if (response.type !== "sync.res") throw new Error("full sync response missing");
        after = response.cursor;
        if (!response.hasMore) break;
      }
      client.send({
        type: "sync.complete",
        generation: snapshot.generation,
        cursor: welcome.cursor,
      });
      const syncAck = await client.waitFor("sync.complete.ack");
      expect(syncAck.type).toBe("sync.complete.ack");
      const acceptedMessage = { ...rejectedMessage, id: "p0-accepted-after-full-sync-ack" };
      client.send({ type: "msg", message: acceptedMessage });
      await waitForMessage(client, acceptedMessage.id);
      expect(host.store.messageById(acceptedMessage.id)).not.toBeNull();
      expect(host.store.validateDeletionCursor(
        host.listDevices().find((device) => device.name === "删除同步屏障设备")!.deviceId,
        snapshot.generation,
        snapshot.through,
      ).valid).toBe(true);
    } finally {
      client.close();
    }
  });

  it("删除快照已确认但全量历史未确认时断线，重连仍必须从头同步", async () => {
    await host.addOutgoing({ type: "text", text: "full-sync-page-a" }, { chatId: "chat" });
    await host.addOutgoing({ type: "text", text: "full-sync-page-b" }, { chatId: "chat" });
    await host.addOutgoing({ type: "text", text: "full-sync-page-c" }, { chatId: "chat" });
    const first = await pairNew("全量同步中断恢复设备", "0.4.0", false);
    const firstPages = await first.waitForSnapshotPages();
    const firstSnapshot = firstPages[firstPages.length - 1]!;
    const firstWelcome = first.take("welcome").find((frame) => frame.type === "welcome");
    if (!firstWelcome || firstWelcome.type !== "welcome") throw new Error("initial full sync welcome missing");
    const paired = first.take("pair.ok").find((frame) => frame.type === "pair.ok");
    if (!paired || paired.type !== "pair.ok") throw new Error("pair response missing device ID");
    first.send({
      type: "deletion.snapshot.ack",
      snapshotId: firstSnapshot.snapshotId,
      generation: firstSnapshot.generation,
      through: firstSnapshot.through,
    });

    // Simulate process death after the deletion checkpoint was committed and ACKed,
    // but before the host receives the separate full-history completion ACK.
    const firstPageStart = first.received.length;
    first.send({ type: "sync.req", after: 0, limit: 1 });
    const firstPage = await first.waitForNext("sync.res", firstPageStart);
    if (firstPage.type !== "sync.res") throw new Error("initial history page missing");
    expect(firstPage.hasMore).toBe(true);
    const gapStart = first.received.length;
    first.send({ type: "sync.req", after: firstWelcome.cursor, limit: 1 });
    const gap = await first.waitForNext("error", gapStart);
    expect(gap.type === "error" && gap.code).toBe("full_sync_cursor_invalid");

    let after = firstPage.cursor;
    while (true) {
      const start = first.received.length;
      first.send({ type: "sync.req", after, limit: 1 });
      const response = await first.waitForNext("sync.res", start);
      if (response.type !== "sync.res") throw new Error("initial history page missing");
      after = response.cursor;
      if (!response.hasMore) break;
    }
    first.close();
    await first.waitClosed();

    const reconnect = await newClient();
    reconnect.identity = first.identity;
    reconnect.master = deriveSessionSecret(reconnect.identity, fromB64(host.publicKeyBase64));
    reconnect.channel = SecureChannel.forClient(reconnect.master);
    reconnect.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "全量同步中断恢复设备",
      platform: "android",
      appVersion: "0.4.0",
      since: firstWelcome.cursor,
      deletionGeneration: firstSnapshot.generation,
      deletionCursor: firstSnapshot.through,
      fullSyncPending: true,
    });
    try {
      const welcome = await reconnect.waitFor("welcome");
      expect(welcome.type === "welcome" && welcome.fullSyncRequired).toBe(true);
      const pages = await reconnect.waitForSnapshotPages();
      const snapshot = pages[pages.length - 1]!;
      reconnect.send({
        type: "deletion.snapshot.ack",
        snapshotId: snapshot.snapshotId,
        generation: snapshot.generation,
        through: snapshot.through,
      });
      const blockedMessage: WhaleMessage = {
        id: "p0-blocked-until-full-history-ack",
        chatId: "chat",
        sender: "mobile",
        ts: Date.now(),
        seq: 0,
        status: "sending",
        payload: { type: "text", text: "删除快照 ACK 不等于全量历史完成" },
      };
      const blockedStart = reconnect.received.length;
      reconnect.send({ type: "msg", message: blockedMessage });
      const blocked = await reconnect.waitForNext("error", blockedStart);
      expect(blocked.type === "error" && blocked.code).toBe("deletion_sync_required");
      expect(host.store.messageById(blockedMessage.id)).toBeNull();

      let cursor = 0;
      while (true) {
        const start = reconnect.received.length;
        reconnect.send({ type: "sync.req", after: cursor, limit: 1 });
        const response = await reconnect.waitForNext("sync.res", start);
        if (response.type !== "sync.res") throw new Error("reconnect history page missing");
        cursor = response.cursor;
        if (!response.hasMore) break;
      }
      reconnect.send({
        type: "sync.complete",
        generation: snapshot.generation,
        cursor: welcome.type === "welcome" ? welcome.cursor : 0,
      });
      const complete = await reconnect.waitFor("sync.complete.ack");
      expect(complete.type).toBe("sync.complete.ack");

      const message: WhaleMessage = {
        id: "p0-message-after-full-history-ack",
        chatId: "chat",
        sender: "mobile",
        ts: Date.now(),
        seq: 0,
        status: "sending",
        payload: { type: "text", text: "全量历史确认后才允许发送" },
      };
      reconnect.send({ type: "msg", message });
      await waitForMessage(reconnect, message.id);
      expect(host.store.messageById(message.id)).not.toBeNull();
    } finally {
      reconnect.close();
    }
  });

  it("超前伪造删除游标会轮换 generation 并触发完整历史重同步", async () => {
    const original = await pairNew("游标校验设备", "0.4.0", false);
    const initialPages = await original.waitForSnapshotPages();
    const initialSnapshot = initialPages[initialPages.length - 1]!;
    original.send({
      type: "deletion.snapshot.ack",
      snapshotId: initialSnapshot.snapshotId,
      generation: initialSnapshot.generation,
      through: initialSnapshot.through,
    });
    const paired = original.take("pair.ok").find((frame) => frame.type === "pair.ok");
    if (!paired || paired.type !== "pair.ok") throw new Error("pair response missing device ID");
    original.close();
    await original.waitClosed();

    const reconnect = await newClient();
    reconnect.identity = original.identity;
    reconnect.master = deriveSessionSecret(reconnect.identity, fromB64(host.publicKeyBase64));
    reconnect.channel = SecureChannel.forClient(reconnect.master);
    reconnect.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "游标校验设备",
      platform: "android",
      appVersion: "0.4.0",
      since: 0,
      deletionGeneration: initialSnapshot.generation,
      deletionCursor: host.store.deletionLedgerState().currentSequence + 1000,
    });
    try {
      const welcome = await reconnect.waitFor("welcome");
      expect(welcome.type === "welcome" && welcome.fullSyncRequired).toBe(true);
      expect(welcome.type === "welcome" && welcome.deletionGeneration).not.toBe(initialSnapshot.generation);
      const recoveredPages = await reconnect.waitForSnapshotPages();
      const snapshot = recoveredPages[recoveredPages.length - 1]!;
      expect(snapshot.generation).toBe(host.store.deletionLedgerState().generation);
      expect(snapshot.through).toBe(host.store.deletionLedgerState().currentSequence);
      reconnect.send({
        type: "deletion.snapshot.ack",
        snapshotId: snapshot.snapshotId,
        generation: snapshot.generation,
        through: snapshot.through,
      });
    } finally {
      reconnect.close();
    }
  });

  it("检测到主机数据库回滚时轮换 deletion generation 并要求客户端全量历史同步", async () => {
    const original = await pairNew("备份恢复检测设备", "0.4.0", false);
    const initialPages = await original.waitForSnapshotPages();
    const initial = initialPages[initialPages.length - 1]!;
    original.send({
      type: "deletion.snapshot.ack",
      snapshotId: initial.snapshotId,
      generation: initial.generation,
      through: initial.through,
    });
    const paired = original.take("pair.ok").find((frame) => frame.type === "pair.ok");
    if (!paired || paired.type !== "pair.ok") throw new Error("pair response missing device ID");
    original.close();
    await original.waitClosed();

    const reconnect = await newClient();
    reconnect.identity = original.identity;
    reconnect.master = deriveSessionSecret(reconnect.identity, fromB64(host.publicKeyBase64));
    reconnect.channel = SecureChannel.forClient(reconnect.master);
    reconnect.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "备份恢复检测设备",
      platform: "android",
      appVersion: "0.4.0",
      since: host.store.maxSeq() + 1000,
      deletionGeneration: initial.generation,
      deletionCursor: initial.through,
    });
    try {
      const welcome = await reconnect.waitFor("welcome");
      expect(welcome.type === "welcome" && welcome.fullSyncRequired).toBe(true);
      expect(welcome.type === "welcome" && welcome.deletionGeneration).not.toBe(initial.generation);
      const pages = await reconnect.waitForSnapshotPages();
      const latest = pages[pages.length - 1]!;
      expect(latest.generation).toBe(host.store.deletionLedgerState().generation);
      reconnect.send({
        type: "deletion.snapshot.ack",
        snapshotId: latest.snapshotId,
        generation: latest.generation,
        through: latest.through,
      });
    } finally {
      reconnect.close();
    }
  });

  it("主机恢复到旧备份后，客户端消息游标超前会触发 generation 轮换和全量同步", async () => {
    const original = await pairNew("数据库回滚恢复设备", "0.4.0", false);
    const initialPages = await original.waitForSnapshotPages();
    const initial = initialPages[initialPages.length - 1]!;
    original.send({
      type: "deletion.snapshot.ack",
      snapshotId: initial.snapshotId,
      generation: initial.generation,
      through: initial.through,
    });
    const paired = original.take("pair.ok").find((frame) => frame.type === "pair.ok");
    if (!paired || paired.type !== "pair.ok") throw new Error("pair response missing device ID");
    original.close();
    await original.waitClosed();

    const reconnect = await newClient();
    reconnect.identity = original.identity;
    reconnect.master = deriveSessionSecret(reconnect.identity, fromB64(host.publicKeyBase64));
    reconnect.channel = SecureChannel.forClient(reconnect.master);
    reconnect.sendPlain({
      type: "hello",
      deviceId: paired.deviceId,
      deviceName: "数据库回滚恢复设备",
      platform: "android",
      appVersion: "0.4.0",
      since: host.store.maxSeq() + 1000,
      deletionGeneration: initial.generation,
      deletionCursor: initial.through,
    });
    try {
      const welcome = await reconnect.waitFor("welcome");
      expect(welcome.type === "welcome" && welcome.fullSyncRequired).toBe(true);
      expect(welcome.type === "welcome" && welcome.deletionGeneration).not.toBe(initial.generation);
      const pages = await reconnect.waitForSnapshotPages();
      const last = pages[pages.length - 1]!;
      reconnect.send({
        type: "deletion.snapshot.ack",
        snapshotId: last.snapshotId,
        generation: last.generation,
        through: last.through,
      });
    } finally {
      reconnect.close();
    }
  });

  it("撤销删除会分配新同步序号，离线设备可以按游标补回消息", async () => {
    const message = await host.sendText("撤销删除后的同步测试");
    host.deleteMessage(message.id);
    expect(host.store.deletedMessageIds()).toContain(message.id);

    const result = host.undoDelete([message.id]);
    expect(result.restored).toBe(1);
    const restored = host.store.messageById(message.id);
    expect(restored).not.toBeNull();
    expect(restored!.seq).toBeGreaterThan(message.seq);
    expect(host.store.deletedMessageIds()).not.toContain(message.id);
    expect(host.store.after(message.seq).some((item) => item.id === message.id)).toBe(true);
  });

  it("手机重发相同消息 ID 时幂等处理，不重复落库或分配序号", async () => {
    const client = await pairNew();
    const message: WhaleMessage = {
      id: "m_retry_idempotent",
      chatId: "chat",
      sender: "mobile",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "重试消息" },
    };

    // Send both copies immediately to simulate a retry racing the first async handler.
    client.send({ type: "msg", message });
    client.send({ type: "msg", message });
    const first = await waitForMessage(client, message.id);
    expect(first.type === "msg" && first.message.seq).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const stored = host.messages.filter((item) => item.id === message.id);
    const echoed = client.take("msg").filter((frame) => frame.type === "msg" && frame.message.id === message.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.seq).toBe(first.type === "msg" ? first.message.seq : -1);
    expect(echoed.length).toBeGreaterThanOrEqual(2);
    expect(echoed.every((frame) => frame.type === "msg" && frame.message.seq === stored[0]?.seq)).toBe(true);
    client.close();
  });

  it("主机发消息：手机收到加密帧", async () => {
    const client = await pairNew();
    const sent = await host.sendText("从电脑发的");
    await new Promise((resolve) => setTimeout(resolve, 120));
    const frames = client.take("msg").filter((frame) => frame.type === "msg" && frame.message.id === sent.id);
    expect(frames.length).toBe(1);
    client.close();
  });

  it("媒体上传下载：Bearer 会话密钥鉴权", async () => {
    const client = await pairNew();
    const token = b64(deriveMediaToken(client.master!));
    const body = Buffer.from("hello media");
    const upload = await fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/upload?name=a.txt&mime=text/plain",
      { method: "POST", headers: { authorization: "Bearer " + token }, body },
    );
    expect(upload.status).toBe(200);
    const record = (await upload.json()) as { id: string; size: number };
    expect(record.size).toBe(body.length);

    const download = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/media/" + record.id, {
      headers: { authorization: "Bearer " + token },
    });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("hello media");

    const denied = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/media/" + record.id);
    expect(denied.status).toBe(401);
    client.close();
  });

  it("解除配对后立即撤销该设备的媒体 Bearer token", async () => {
    const client = await pairNew("媒体撤销测试设备");
    const token = b64(deriveMediaToken(client.master!));
    const uploaded = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/upload?name=revocation.txt", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: Buffer.from("private media"),
    });
    expect(uploaded.status).toBe(200);
    const record = (await uploaded.json()) as { id: string };
    const mediaUrl = "https://127.0.0.1:" + host.mediaPort + "/media/" + record.id;
    const before = await fetchTls(mediaUrl, {
      headers: { authorization: "Bearer " + token },
    });
    expect(before.status).toBe(200);
    // Video playback uses query credentials when the platform cannot attach headers.
    const beforeQuery = await fetchTls(mediaUrl + "?token=" + encodeURIComponent(token));
    expect(beforeQuery.status).toBe(200);

    // Reject duplicate token keys and unrelated query parameters to avoid
    // ambiguous parsing and accidental credential forwarding.
    const duplicateQuery = await fetchTls(
      mediaUrl + "?token=" + encodeURIComponent(token) + "&token=" + encodeURIComponent(token),
    );
    expect(duplicateQuery.status).toBe(401);
    const mixedQuery = await fetchTls(mediaUrl + "?token=" + encodeURIComponent(token) + "&download=1");
    expect(mixedQuery.status).toBe(401);

    // Query credentials are permitted only for GET /media/:sha256 (video playback).
    // They must not authorize uploads or state-changing/control endpoints.
    const queryUpload = await fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/upload?token=" + encodeURIComponent(token),
      { method: "POST", body: Buffer.from("query token must not upload") },
    );
    expect(queryUpload.status).toBe(401);
    const queryStickerAdd = await fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/sticker-add?token=" + encodeURIComponent(token),
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    expect(queryStickerAdd.status).toBe(401);
    const queryStickerList = await fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/stickers?token=" + encodeURIComponent(token),
    );
    expect(queryStickerList.status).toBe(401);

    await host.unpair(client.deviceId!);
    const after = await fetchTls(mediaUrl, {
      headers: { authorization: "Bearer " + token },
    });
    expect(after.status).toBe(401);
    // Revocation must cover both supported credential transports immediately.
    const afterQuery = await fetchTls(mediaUrl + "?token=" + encodeURIComponent(token));
    expect(afterQuery.status).toBe(401);
    client.close();
  });

  it("媒体服务的 JSON 控制接口限制请求体大小并返回 413", async () => {
    const client = await pairNew("请求体限制测试设备");
    const response = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/sticker-add", {
      method: "POST",
      headers: { authorization: "Bearer " + b64(deriveMediaToken(client.master!)) },
      body: "x".repeat(128 * 1024 + 1),
    });
    expect(response.status).toBe(413);
    client.close();
  });

  it("媒体下载：中文文件名不能让响应头崩掉", async () => {
    const client = await pairNew();
    const token = b64(deriveMediaToken(client.master!));
    const name = "月が綺麗ねと言われたいMS PGothic.ttf";
    const upload = await fetchTls(
      "https://127.0.0.1:" + host.mediaPort + "/upload?name=" + encodeURIComponent(name) + "&mime=font/ttf",
      { method: "POST", headers: { authorization: "Bearer " + token }, body: Buffer.from("font-bytes") },
    );
    expect(upload.status).toBe(200);
    const record = (await upload.json()) as { id: string };
    const download = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/media/" + record.id, {
      headers: { authorization: "Bearer " + token },
    });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("font-bytes");
    client.close();
  });

  it("API 与媒体服务对格式错误的 JSON 返回 400，且不泄漏异常堆栈", async () => {
    const client = await pairNew("异常请求测试设备");
    try {
      const apiResponse = await fetch("http://127.0.0.1:" + host.apiPort + "/send", {
        method: "POST",
        headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
        body: "{invalid",
      });
      expect(apiResponse.status).toBe(400);
      expect(await apiResponse.text()).toContain("JSON 格式无效");

      const mediaResponse = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/sticker-add", {
        method: "POST",
        headers: { authorization: "Bearer " + b64(deriveMediaToken(client.master!)) },
        body: "{invalid",
      });
      expect(mediaResponse.status).toBe(400);
      expect(await mediaResponse.text()).toBe("JSON 格式无效");
    } finally {
      client.close();
    }
  });

  it("媒体上传中途断连后服务继续可用且不写入残缺文件", async () => {
    const client = await pairNew("媒体断连测试设备");
    const token = b64(deriveMediaToken(client.master!));
    const socket = tlsConnect({ port: host.mediaPort, host: "127.0.0.1", servername: "whalechat.local", rejectUnauthorized: false });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", resolve);
        socket.once("error", reject);
      });
      await new Promise<void>((resolve, reject) => {
        socket.write(
          "POST /upload HTTP/1.1\r\n" +
          "Host: 127.0.0.1\r\n" +
          "Authorization: Bearer " + token + "\r\n" +
          "Content-Length: 4096\r\n" +
          "Connection: close\r\n\r\npartial",
          (error) => error ? reject(error) : resolve(),
        );
      });
      socket.destroy();
      await new Promise<void>((resolve) => socket.once("close", () => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const ping = await fetchTls("https://127.0.0.1:" + host.mediaPort + "/ping");
      expect(ping.status).toBe(200);
      expect(await ping.text()).toBe("whalechat-media");
    } finally {
      socket.destroy();
      client.close();
    }
  });

  it("API 与插件 SSE 客户端断连后均从活动集合移除", async () => {
    const response = await fetch("http://127.0.0.1:" + host.apiPort + "/events?token=" + encodeURIComponent(host.apiToken), {
      headers: { accept: "text/event-stream" },
    });
    expect(response.status).toBe(200);
    expect(host.uiOnline).toBe(true);
    await response.body?.cancel();
    const uiDeadline = Date.now() + 1000;
    while (host.uiOnline && Date.now() < uiDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.uiOnline).toBe(false);

    const pluginResponse = await fetch("http://127.0.0.1:" + host.apiPort + "/plugin/events?token=" + encodeURIComponent(host.apiToken), {
      headers: { accept: "text/event-stream" },
    });
    expect(pluginResponse.status).toBe(200);
    expect(host.pluginOnline).toBe(true);
    await pluginResponse.body?.cancel();
    const pluginDeadline = Date.now() + 1000;
    while (host.pluginOnline && Date.now() < pluginDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.pluginOnline).toBe(false);
  });

  it("本地 API：状态、发消息、历史", async () => {
    const base = "http://127.0.0.1:" + host.apiPort;
    const token = { "x-whale-token": host.apiToken };
    const unauthorizedState = await fetch(base + "/state");
    expect(unauthorizedState.status).toBe(401);
    const unauthorizedHistory = await fetch(base + "/history?chatId=chat");
    expect(unauthorizedHistory.status).toBe(401);

    const unauthorizedEvents = await fetch(base + "/events");
    expect(unauthorizedEvents.status).toBe(401);

    const preflight = await fetch(base + "/state", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost",
        "access-control-request-method": "GET",
        "access-control-request-headers": "x-whale-token",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers") ?? "").toContain("x-whale-token");

    const eventStream = await fetch(base + "/events?token=" + encodeURIComponent(host.apiToken), {
      headers: { accept: "text/event-stream" },
    });
    expect(eventStream.status).toBe(200);
    await eventStream.body?.cancel();

    const health = (await (await fetch(base + "/health", { headers: token })).json()) as { protocol: number };
    expect(health.protocol).toBe(1);

    const state = (await (await fetch(base + "/state", { headers: token })).json()) as { conversations: unknown[] };
    expect(state.conversations.length).toBeGreaterThan(0);

    const reply = await fetch(base + "/send", {
      method: "POST",
      headers: { "content-type": "application/json" , "x-whale-token": host.apiToken },
      body: JSON.stringify({ text: "api 发的" }),
    });
    expect(reply.status).toBe(200);
    const sent = (await reply.json()) as { message: WhaleMessage };
    expect(sent.message.payload.type).toBe("text");

    const history = (await (await fetch(base + "/history?chatId=chat", { headers: token })).json()) as {
      messages: WhaleMessage[];
    };
    expect(history.messages.some((m) => m.id === sent.message.id)).toBe(true);
  });

  it("未知设备 hello 被拒绝，已配对设备 hello 能收到 welcome", async () => {
    const stranger = await newClient();
    stranger.sendPlain({
      type: "hello",
      deviceId: "dev_unknown",
      deviceName: "陌生设备",
      platform: "android",
      appVersion: "0.1.0",
      since: 0,
    });
    const error = await stranger.waitFor("error");
    expect(error.type === "error" && error.code).toBe("unpaired");
    stranger.close();

    const client = await pairNew();
    const again = await newClient();
    again.identity = client.identity;
    again.master = deriveSessionSecret(client.identity, fromB64(host.publicKeyBase64));
    again.channel = SecureChannel.forClient(again.master);
    again.sendPlain({
      type: "hello",
      deviceId: host.peer!.deviceId,
      deviceName: "测试手机",
      platform: "android",
      appVersion: "0.1.0",
      since: 0,
    });
    const welcome = await again.waitFor("welcome");
    expect(welcome.type).toBe("welcome");
    again.close();
    client.close();
  });

  it("日记：心情、日期都按选的那天存", () => {
    const first = host.addDiary({ date: "2026-12-01", author: "pc", text: "补写的日记", mood: "开心" });
    expect(first.date).toBe("2026-12-01");
    expect(first.mood).toBe("开心");
    const moodOnly = host.addDiary({ text: "", author: "pc", mood: "累" });
    expect(moodOnly.mood).toBe("累");
    expect(moodOnly.text).toBe("");
    const all = host.listDiaries(50);
    expect(all.some((item) => item.id === first.id && item.mood === "开心")).toBe(true);
  });

  it("群聊没了：新建会话只会建 AI 会话", async () => {
    const created = await host.createConversation("新会话", "三句话以内");
    expect(created.kind).toBe("ai");
    expect(created.id.startsWith("ai:")).toBe(true);
    await host.deleteConversation(created.id);
    expect(host.conversations.some((item) => item.id === created.id)).toBe(false);
  });

  it("删除会话：电脑↔手机那条删不掉，AI 会话能删", async () => {
    await host.deleteConversation("chat");
    expect(host.conversations.some((item) => item.id === "chat")).toBe(true);
    const created = await host.createConversation("删我", "");
    await host.deleteConversation(created.id);
    expect(host.conversations.some((item) => item.id === created.id)).toBe(false);
  });

  it("声音插件的音色列表：坏条目丢掉、存得住、能读回", () => {
    host.setVoiceOptions({
      voices: [
        { id: "vu01", engine: "rvc", name: "yu1", available: true },
        { id: "", engine: "gpt", name: "没 id", available: true },
        { id: "gpt1", engine: "gpt", name: "GPT 音色", available: false },
        { id: "weird", engine: "other", name: "奇怪引擎", available: true },
        { id: "vu01", engine: "rvc", name: "重复条目", available: true },
      ],
      defaults: { rvc: "vu01", gpt: null },
    });
    const options = host.voiceOptions();
    expect(options.voices.map((item) => item.id)).toEqual(["vu01", "gpt1"]);
    expect(options.voices.find((item) => item.id === "vu01")?.name).toBe("yu1");
    expect(options.voices.find((item) => item.id === "gpt1")?.available).toBe(false);
    expect(options.defaults.rvc).toBe("vu01");
    expect(options.defaults.gpt).toBeNull();
    expect(options.updatedAt).toBeGreaterThan(0);
  });

  it("完整数据目录恢复到第二个主机时保留 DB、媒体、设备身份和 TLS 指纹；显式轮换会改变指纹", async () => {
    const sourceDir = mkdtempSync(path.join(tmpdir(), "whale-full-backup-source-"));
    const targetParent = mkdtempSync(path.join(tmpdir(), "whale-full-backup-target-"));
    const targetDir = path.join(targetParent, "restored-host");
    let source: HostService | null = null;
    let restored: HostService | null = null;
    let rotated: HostService | null = null;
    try {
      source = new HostService(resolvePaths(sourceDir));
      source.init();
      await source.start();
      source.beginPairing();
      const sourcePairing = parsePairing(source.pairingCode!);
      const sourceToken = source.apiToken;
      const sourcePublicKey = source.identity.publicKeyBase64;
      const peer = {
        deviceId: "backup-restore-device",
        name: "备份恢复设备",
        publicKeyBase64: "backup-restore-public-key",
        pairedAt: Date.now(),
      };
      source.store.savePeer(peer);
      source.store.recordDeletion("backup-restore-deleted-id");
      const mediaBytes = Buffer.from("backup-media-payload");
      const media = await source.saveMedia(mediaBytes, "backup-media.bin", "application/octet-stream");
      source.store.addPhoto({ mediaId: media.id, caption: "restored photo" });
      const deletionState = source.store.deletionLedgerState();

      // A complete stopped-host backup is the entire private data directory,
      // not just the automatic database-only .db snapshot in backups/.
      await source.dispose();
      source = null;
      cpSync(sourceDir, targetDir, { recursive: true });

      restored = new HostService(resolvePaths(targetDir));
      restored.init();
      await restored.start();
      restored.beginPairing();
      const restoredPairing = parsePairing(restored.pairingCode!);
      expect(restoredPairing.tlsCertSha256Fingerprint).toBe(sourcePairing.tlsCertSha256Fingerprint);
      expect(restored.apiToken).toBe(sourceToken);
      expect(restored.identity.publicKeyBase64).toBe(sourcePublicKey);
      expect(restored.store.findPeer(peer.deviceId)).toMatchObject({ deviceId: peer.deviceId, publicKeyBase64: peer.publicKeyBase64 });
      expect(restored.store.deletionLedgerState()).toEqual(deletionState);
      expect(restored.store.hasDeletion("backup-restore-deleted-id")).toBe(true);
      expect(restored.store.getMedia(media.id)).toMatchObject({ id: media.id, size: mediaBytes.length });
      expect(restored.store.listPhotos().some((photo) => photo.mediaId === media.id)).toBe(true);
      expect(existsSync(path.join(restored.paths.mediaDir, media.id))).toBe(true);
      if (process.platform !== "win32") expect(statSync(targetDir).mode & 0o077).toBe(0);

      await restored.dispose();
      restored = null;
      rmSync(path.join(targetDir, "host-tls.key.pem"), { force: true });
      rmSync(path.join(targetDir, "host-tls.cert.pem"), { force: true });

      rotated = new HostService(resolvePaths(targetDir));
      rotated.init();
      await rotated.start();
      rotated.beginPairing();
      const rotatedPairing = parsePairing(rotated.pairingCode!);
      expect(rotatedPairing.tlsCertSha256Fingerprint).not.toBe(sourcePairing.tlsCertSha256Fingerprint);
      // Explicit TLS rotation keeps app data but invalidates every existing client pin.
      expect(rotated.apiToken).toBe(sourceToken);
      expect(rotated.store.getMedia(media.id)).not.toBeNull();
      expect(rotated.identity.publicKeyBase64).toBe(sourcePublicKey);
    } finally {
      await source?.dispose();
      await restored?.dispose();
      await rotated?.dispose();
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetParent, { recursive: true, force: true });
    }
  });

  it("内部生成媒体与 HTTP 上传共用同一总配额，不能绕过限制", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "whale-host-media-quota-"));
    const host2 = new HostService(resolvePaths(dir2), { mediaMaxBytes: 5 });
    try {
      const first = await host2.saveMedia(Buffer.from("12345"), "first.bin", "application/octet-stream");
      expect(first.size).toBe(5);
      await expect(host2.saveMedia(Buffer.from("x"), "overflow.bin", "application/octet-stream"))
        .rejects.toBeInstanceOf(MediaStorageQuotaExceededError);
      // Identical content-addressed data is already on disk and does not consume quota twice.
      const duplicate = await host2.saveMedia(Buffer.from("12345"), "duplicate.bin", "application/octet-stream");
      expect(duplicate.id).toBe(first.id);
      expect(host2.store.listMediaIds().map((row) => row.id)).toEqual([first.id]);
      expect(readdirSync(host2.paths.mediaDir)).toEqual([first.id]);
    } finally {
      await host2.dispose();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("孤儿媒体清理必须保留日记、空间相册、表情包、照片和两类头像引用", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "whale-media-references-"));
    const host2 = new HostService(resolvePaths(dir2));
    try {
      const save = (name: string) => host2.saveMedia(Buffer.from("media:" + name), name + ".png", "image/png");
      const [diary, moment, sticker, photo, conversationAvatar, userAvatar, orphan] = await Promise.all([
        save("diary"), save("moment"), save("sticker"), save("photo"),
        save("conversation-avatar"), save("user-avatar"), save("orphan"),
      ]);

      host2.store.addDiary({
        id: "diary-media-reference",
        date: "2026-12-30",
        author: "pc",
        text: "日记附件",
        media: [{ mediaId: diary.id, kind: "image" }],
        createdAt: Date.now(),
      });
      host2.store.addMoment({ author: "pc", text: "空间动态", images: [moment.id] });
      host2.store.addSticker({ id: "sticker-media-reference", name: "测试表情", mediaId: sticker.id, createdAt: Date.now() });
      host2.store.addPhoto({ mediaId: photo.id, caption: "相册照片" });
      host2.store.saveConversation({
        id: "conversation-avatar-reference",
        title: "会话头像引用",
        kind: "direct",
        role: "",
        updatedAt: Date.now(),
        avatarMediaId: conversationAvatar.id,
      });
      host2.store.setAvatar("user-avatar-reference", userAvatar.id);

      const result = host2.cleanOrphans();
      expect(result.removed).toBe(1);
      const retained = new Set(host2.store.listMediaIds().map((row) => row.id));
      expect(retained.has(diary.id)).toBe(true);
      expect(retained.has(moment.id)).toBe(true);
      expect(retained.has(sticker.id)).toBe(true);
      expect(retained.has(photo.id)).toBe(true);
      expect(retained.has(conversationAvatar.id)).toBe(true);
      expect(retained.has(userAvatar.id)).toBe(true);
      expect(retained.has(orphan.id)).toBe(false);

      const dbPath = resolvePaths(dir2).dbPath;
      const expectedDbBytes = [dbPath, dbPath + "-wal", dbPath + "-shm"].reduce((total, file) => {
        try {
          return total + statSync(file).size;
        } catch {
          return total;
        }
      }, 0);
      expect(host2.storageStats().dbBytes).toBe(expectedDbBytes);
    } finally {
      await host2.dispose();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("老库里的群会话：启动时清掉，不只是藏起来", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "whale-host-group-"));
    try {
      // 先造一个带群会话的老库
      const seed = MessageStore.open(resolvePaths(dir2).dbPath);
      seed.saveConversation({ id: "group:old", title: "旧群", kind: "group", role: "", updatedAt: 1 });
      seed.saveConversation({ id: "chat", title: "聊天", kind: "chat", role: "", updatedAt: 1 });
      seed.close();

      const host2 = new HostService(resolvePaths(dir2));
      host2.init();
      expect(host2.conversations.some((item) => item.id === "group:old")).toBe(false);
      expect(host2.conversations.some((item) => item.id === "chat")).toBe(true);
      await host2.dispose();
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

describe("HostService WebSocket lifecycle", () => {
  it("does not send host broadcasts to an unauthenticated WebSocket connection", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-unauthenticated-broadcast-"));
    const host2 = new HostService(resolvePaths(dir));
    let unauthenticated: TestClient | null = null;
    try {
      host2.init();
      await host2.start();
      unauthenticated = await TestClient.connect(host2.wsPort);
      await host2.sendText("这条消息只能发给已配对设备");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unauthenticated.received).toHaveLength(0);
    } finally {
      unauthenticated?.close();
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("长期离线设备撤销配对后旧身份失效，重新配对创建新 epoch 并重放全部历史删除", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-repair-epoch-"));
    const host2 = new HostService(resolvePaths(dir));
    let original: TestClient | null = null;
    let renewed: TestClient | null = null;
    let stale: TestClient | null = null;
    try {
      host2.init();
      await host2.start();
      const oldMessage = await host2.sendText("重配对后仍须保持删除");
      host2.beginPairing();
      original = await TestClient.connect(host2.wsPort);
      await original.pair(host2.pairingCode!, "长期离线设备", "2.0.0", false);
      const firstSnapshot = await original.waitFor("deletion.snapshot");
      if (firstSnapshot.type !== "deletion.snapshot") throw new Error("initial snapshot missing");
      original.send({
        type: "deletion.snapshot.ack",
        snapshotId: firstSnapshot.snapshotId,
        generation: firstSnapshot.generation,
        through: firstSnapshot.through,
      });
      const oldPair = original.take("pair.ok").find((frame) => frame.type === "pair.ok");
      if (!oldPair || oldPair.type !== "pair.ok") throw new Error("initial pair identity missing");

      original.close();
      await original.waitClosed();
      host2.deleteMessage(oldMessage.id);
      expect(host2.store.hasDeletion(oldMessage.id)).toBe(true);
      expect(host2.store.allDeletedMessageIds()).toContain(oldMessage.id);

      await host2.unpair(oldPair.deviceId);
      stale = await TestClient.connect(host2.wsPort);
      stale.identity = original.identity;
      stale.master = deriveSessionSecret(stale.identity, fromB64(host2.publicKeyBase64));
      stale.channel = SecureChannel.forClient(stale.master);
      stale.sendPlain({
        type: "hello",
        deviceId: oldPair.deviceId,
        deviceName: "长期离线设备",
        platform: "android",
        appVersion: "0.4.0",
        since: 0,
        deletionGeneration: firstSnapshot.generation,
        deletionCursor: firstSnapshot.through,
      });
      const rejected = await stale.waitFor("error");
      expect(rejected.type === "error" && rejected.code).toBe("unpaired");

      host2.beginPairing();
      renewed = await TestClient.connect(host2.wsPort);
      renewed.identity = original.identity;
      await renewed.pair(host2.pairingCode!, "长期离线设备重新配对", "2.0.0", false);
      const newPair = renewed.take("pair.ok").find((frame) => frame.type === "pair.ok");
      expect(newPair?.type).toBe("pair.ok");
      if (!newPair || newPair.type !== "pair.ok") throw new Error("new pair identity missing");
      expect(newPair.deviceId).not.toBe(oldPair.deviceId);
      const newSnapshot = await renewed.waitFor("deletion.snapshot");
      expect(newSnapshot.type).toBe("deletion.snapshot");
      if (newSnapshot.type !== "deletion.snapshot") throw new Error("re-pair snapshot missing");
      expect(newSnapshot.ids).toContain(oldMessage.id);
      renewed.send({
        type: "deletion.snapshot.ack",
        snapshotId: newSnapshot.snapshotId,
        generation: newSnapshot.generation,
        through: newSnapshot.through,
      });
    } finally {
      original?.close();
      renewed?.close();
      stale?.close();
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("全部解除配对时关闭每一台已配对设备的 WebSocket", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-unpair-"));
    const host2 = new HostService(resolvePaths(dir));
    try {
      host2.init();
      await host2.start();
      const pair = async (name: string): Promise<TestClient> => {
        host2.beginPairing();
        const client = await TestClient.connect(host2.wsPort);
        await client.pair(host2.pairingCode!, name);
        return client;
      };
      const first = await pair("解除配对设备一");
      const second = await pair("解除配对设备二");
      expect(host2.listDevices().filter((device) => device.online)).toHaveLength(2);

      await host2.unpair();
      await Promise.all([first.waitClosed(), second.waitClosed()]);
      expect(host2.phoneOnline).toBe(false);
      expect(host2.listDevices()).toHaveLength(0);
    } finally {
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("反复配对并断开连接后不残留在线设备", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-reconnect-churn-"));
    const host2 = new HostService(resolvePaths(dir));
    const clients: TestClient[] = [];
    try {
      host2.init();
      await host2.start();

      for (let index = 0; index < 10; index += 1) {
        host2.beginPairing();
        const client = await TestClient.connect(host2.wsPort);
        clients.push(client);
        await client.pair(host2.pairingCode!, "重连测试设备 " + index);
        client.close();
        await client.waitClosed();
      }

      const deadline = Date.now() + 2000;
      while (host2.phoneOnline && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(host2.phoneOnline).toBe(false);
      expect(host2.listDevices()).toHaveLength(10);
      expect(host2.listDevices().every((device) => !device.online)).toBe(true);
    } finally {
      for (const client of clients) client.close();
      await host2.unpair();
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("解除最近连接的设备后，剩余设备仍能收到输入状态通知", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-unpair-one-"));
    const host2 = new HostService(resolvePaths(dir));
    try {
      host2.init();
      await host2.start();
      const pair = async (name: string): Promise<TestClient> => {
        host2.beginPairing();
        const client = await TestClient.connect(host2.wsPort);
        await client.pair(host2.pairingCode!, name);
        return client;
      };
      const first = await pair("保留设备");
      const second = await pair("待解除设备");
      const secondDevice = host2.listDevices().find((device) => device.name === "待解除设备");
      expect(secondDevice).toBeTruthy();

      await host2.unpair(secondDevice!.deviceId);
      await second.waitClosed();
      expect(host2.listDevices()).toEqual([
        expect.objectContaining({ name: "保留设备", online: true }),
      ]);

      host2.sendTyping(true);
      const typing = await first.waitFor("typing");
      expect(typing.type === "typing" && typing.typing).toBe(true);
      first.close();
    } finally {
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("停服时强制关闭未完成的媒体上传请求，避免资源释放卡住", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-stalled-upload-"));
    const host2 = new HostService(resolvePaths(dir));
    host2.wsPort = 0;
    host2.mediaPort = 0;
    host2.apiPort = 0;
    let socket: TLSSocket | null = null;
    try {
      host2.init();
      await host2.start();
      socket = tlsConnect({ port: host2.mediaPort, host: "127.0.0.1", servername: "whalechat.local", rejectUnauthorized: false });
      const uploadSocket = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", resolve);
        socket.once("error", reject);
      });
      uploadSocket.write(
        "POST /upload HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Length: 1000000\r\n" +
        "Connection: keep-alive\r\n\r\npartial",
      );
      const stopped = host2.stop();
      await Promise.race([
        stopped,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("停服等待未完成上传超时")), 1500)),
      ]);
      await new Promise<void>((resolve) => {
        if (uploadSocket.destroyed) return resolve();
        uploadSocket.once("close", () => resolve());
      });
      expect(host2.state).toBe("stopped");
    } finally {
      socket?.destroy();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("停服时强制关闭未完成的本地 API 请求，避免导入或发送请求阻塞释放", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-stalled-api-"));
    const host2 = new HostService(resolvePaths(dir));
    let socket: Socket | null = null;
    try {
      host2.wsPort = 0;
      host2.mediaPort = 0;
      host2.apiPort = 0;
      host2.init();
      await host2.start();
      socket = connect({ port: host2.apiPort, host: "127.0.0.1" });
      await new Promise<void>((resolve, reject) => {
        socket!.once("connect", resolve);
        socket!.once("error", reject);
      });
      socket.write(
        "POST /send HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\n" +
        "X-Whale-Token: " + host2.apiToken + "\r\n" +
        "Content-Length: 1000000\r\n" +
        "Connection: keep-alive\r\n\r\n{",
      );
      await Promise.race([
        host2.stop(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("停服等待未完成 API 请求超时")), 1500)),
      ]);
      await new Promise<void>((resolve) => {
        if (socket!.destroyed) return resolve();
        socket!.once("close", () => resolve());
      });
      expect(host2.state).toBe("stopped");
    } finally {
      socket?.destroy();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("API 端口绑定失败时回滚已经启动的 WebSocket 与媒体监听", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-partial-start-"));
    const occupied = createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("测试占用端口失败");
    const host2 = new HostService(resolvePaths(dir));
    host2.wsPort = 0;
    host2.mediaPort = 0;
    host2.apiPort = address.port;
    try {
      host2.init();
      await host2.start();
      expect(host2.state).toBe("failed");
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      await expect(fetchTls("https://127.0.0.1:" + host2.wsPort, {
        signal: AbortSignal.timeout(500),
      })).rejects.toBeTruthy();
      await expect(fetchTls("https://127.0.0.1:" + host2.mediaPort + "/ping", {
        signal: AbortSignal.timeout(500),
      })).rejects.toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => {
        if (!occupied.listening) return resolve();
        occupied.close(() => resolve());
      });
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("启动过程中立即 stop：等待监听绑定完成后再完整释放服务", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-start-stop-race-"));
    const host2 = new HostService(resolvePaths(dir));
    try {
      host2.init();
      const starting = host2.start();
      // Let startInternal enter the first asynchronous listen operation.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const stopping = host2.stop();
      await Promise.all([starting, stopping]);
      expect(host2.state).toBe("stopped");
      expect(host2.phoneOnline).toBe(false);
      await expect(fetch("http://127.0.0.1:" + host2.apiPort + "/health", {
        signal: AbortSignal.timeout(500),
      })).rejects.toBeTruthy();
      await expect(fetchTls("https://127.0.0.1:" + host2.mediaPort + "/ping", {
        signal: AbortSignal.timeout(500),
      })).rejects.toBeTruthy();
    } finally {
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("多设备并发发送压力测试：每条消息恰好广播一次且所有连接保持在线", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-multi-device-load-"));
    const host2 = new HostService(resolvePaths(dir));
    const clients: TestClient[] = [];
    try {
      host2.init();
      await host2.start();
      for (let index = 0; index < 6; index += 1) {
        host2.beginPairing();
        const client = await TestClient.connect(host2.wsPort);
        clients.push(client);
        await client.pair(host2.pairingCode!, "压力设备 " + index);
      }
      const sent = await Promise.all(
        Array.from({ length: 30 }, (_, index) => host2.sendText("多设备压力消息 " + index)),
      );
      for (const client of clients) {
        const received = await Promise.all(sent.map((message) => waitForMessage(client, message.id)));
        expect(received).toHaveLength(30);
        expect(new Set(received.map((frame) => frame.type === "msg" ? frame.message.id : "")).size).toBe(30);
      }
      expect(host2.listDevices().filter((device) => device.online)).toHaveLength(6);
    } finally {
      for (const client of clients) client.close();
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("dispose 等待正在执行的日历循环结束后再关闭 SQLite", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-calendar-shutdown-"));
    const host2 = new HostService(resolvePaths(dir));
    host2.wsPort = 0;
    host2.mediaPort = 0;
    host2.apiPort = 0;
    let releaseTick!: () => void;
    const tickGate = new Promise<void>((resolve) => { releaseTick = resolve; });

    try {
      host2.init();
      await host2.start();
      const tick = vi.spyOn(host2, "calendarTick").mockImplementation(() => tickGate);
      const runLoop = (host2 as unknown as { runCalendarLoop(): Promise<void> }).runCalendarLoop();
      const disposing = host2.dispose();
      let disposed = false;
      void disposing.then(() => { disposed = true; });

      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(disposed).toBe(false);

      releaseTick();
      await Promise.all([runLoop, disposing]);
      expect(host2.state).toBe("stopped");
      expect(tick).toHaveBeenCalledTimes(1);
      await expect(host2.start()).rejects.toThrow("HostService 已释放");
    } finally {
      releaseTick();
      await host2.dispose().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("stop 后可在同一 HostService 实例上重新启动全部监听", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-restart-"));
    const host2 = new HostService(resolvePaths(dir));
    host2.wsPort = 0;
    host2.mediaPort = 0;
    host2.apiPort = 0;

    const probe = async (): Promise<void> => {
      const ws = await fetchTls("https://127.0.0.1:" + host2.wsPort + "/");
      expect(ws.status).toBe(200);
      expect(await ws.text()).toBe("whalechat-ws");

      const media = await fetchTls("https://127.0.0.1:" + host2.mediaPort + "/ping");
      expect(media.status).toBe(200);
      expect(await media.text()).toBe("whalechat-media");

      const api = await fetch("http://127.0.0.1:" + host2.apiPort + "/state", {
        headers: { "x-whale-token": host2.apiToken },
      });
      expect(api.status).toBe(200);
    };

    try {
      host2.init();
      await host2.start();
      expect(host2.state).toBe("running");
      await probe();

      await host2.stop();
      expect(host2.state).toBe("stopped");
      await expect(fetch("http://127.0.0.1:" + host2.apiPort + "/state", {
        headers: { "x-whale-token": host2.apiToken },
        signal: AbortSignal.timeout(500),
      })).rejects.toBeTruthy();

      await host2.start();
      expect(host2.state).toBe("running");
      await probe();
    } finally {
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("直接 dispose 时等待全部服务关闭，且并发 dispose 只执行一次", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-dispose-"));
    const host2 = new HostService(resolvePaths(dir));
    let client: TestClient | null = null;
    try {
      host2.init();
      await host2.start();
      host2.beginPairing();
      client = await TestClient.connect(host2.wsPort);
      await client.pair(host2.pairingCode!, "dispose 测试设备");

      await Promise.all([host2.dispose(), host2.dispose()]);
      await client.waitClosed();
      expect(host2.state).toBe("stopped");
      expect(host2.phoneOnline).toBe(false);
      await expect(host2.start()).rejects.toThrow("HostService 已释放");
    } finally {
      await host2.dispose();
      client?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("start() 后立即 dispose：取消尚未进入执行队列的启动并完成数据库释放", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-immediate-dispose-"));
    const host2 = new HostService(resolvePaths(dir));
    try {
      host2.init();
      const starting = host2.start();
      const disposing = host2.dispose();

      await expect(Promise.all([starting, disposing])).resolves.toEqual([undefined, undefined]);
      expect(host2.state).toBe("stopped");
      await expect(host2.start()).rejects.toThrow("HostService 已释放");
    } finally {
      await host2.dispose().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("停止服务时关闭所有已配对设备连接，不因最后一条 socket 之外的连接而挂起", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-stop-"));
    const host2 = new HostService(resolvePaths(dir));
    try {
      host2.init();
      await host2.start();
      const pair = async (name: string): Promise<TestClient> => {
        host2.beginPairing();
        const client = await TestClient.connect(host2.wsPort);
        await client.pair(host2.pairingCode!, name);
        return client;
      };
      const first = await pair("并发连接设备一");
      const second = await pair("并发连接设备二");
      expect(host2.listDevices().filter((device) => device.online)).toHaveLength(2);

      const firstStop = host2.stop();
      const secondStop = host2.stop();
      expect(secondStop).toBe(firstStop);
      await Promise.all([firstStop, secondStop]);
      expect(host2.phoneOnline).toBe(false);
      expect(host2.listDevices().every((device) => !device.online)).toBe(true);
      first.close();
      second.close();
    } finally {
      await host2.stop();
      await host2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);
});

});

describe("空间说说广播", () => {
  let host: HostService;
  let dir: string;
  let base: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "whale-moments-ws-"));
    process.env.WHALE_WS_PORT = "0";
    process.env.WHALE_MEDIA_PORT = "0";
    process.env.WHALE_API_PORT = "0";
    host = new HostService(resolvePaths(dir));
    host.init();
    await host.start();
    base = "http://127.0.0.1:" + host.apiPort;
  });

  afterAll(async () => {
    await host.stop();
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("插件 POST /moments 后，已配对手机收到 space/moments 完整快照（Android 空间页据此刷新）", async () => {
    host.beginPairing();
    const client = await TestClient.connect(host.wsPort);
    await client.pair(host.pairingCode!, "说说刷新手机");
    try {
      const mark = client.received.length;
      const response = await fetch(base + "/moments", {
        method: "POST",
        headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
        body: JSON.stringify({ author: "dsh", text: "大肥鱼自己发的说说" }),
      });
      expect(response.status).toBe(200);
      const frame = await client.waitForNext("space", mark);
      expect(frame.type).toBe("space");
      if (frame.type !== "space") throw new Error("expected space frame");
      expect(frame.op).toBe("moments");
      const payload = frame.payload as { moments?: Array<{ author: string; text: string }> };
      expect(Array.isArray(payload.moments)).toBe(true);
      expect(payload.moments!.some((m) => m.author === "dsh" && m.text === "大肥鱼自己发的说说")).toBe(true);
    } finally {
      client.close();
    }
  }, 15000);
});
