import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessageStore } from "../src/store.js";
import { MediaHttpServer } from "../src/media-server.js";
import { loadOrCreateHostTlsIdentity } from "../src/tls-identity.js";
import { fetchTls } from "./tls-test-utils.js";

const runningMediaServers: MediaHttpServer[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(runningMediaServers.splice(0).map((server) => server.stop()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});
import {
  contentDisposition,
  detectMediaMime,
  isValidMediaId,
  matchesMediaToken,
  sanitizeMediaName,
  readBody,
  RequestBodyTooLargeError,
} from "../src/media-server.js";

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

describe("media content validation", () => {
  it("detects content from signatures instead of trusting a caller MIME type", () => {
    expect(detectMediaMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectMediaMime(Buffer.from("<html><script>alert(1)</script></html>"))).toBe("application/octet-stream");
    expect(detectMediaMime(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
  });

  it("sanitizes path separators and control characters from uploaded names", () => {
    expect(sanitizeMediaName("../folder\\\\evil.html")).toBe(".._folder__evil.html");
    expect(sanitizeMediaName("  ")).toBe("file");
    expect(sanitizeMediaName("a\r\nb")).toBe("ab");
  });

  it("defaults untrusted downloads to attachment and only allows explicit safe inline disposition", () => {
    expect(contentDisposition("report.html")).toContain("attachment;");
    expect(contentDisposition("photo.png", "inline")).toContain("inline;");
    expect(contentDisposition("..\\\\x.html")).not.toContain("..\\\\");
  });
});

describe("media bearer authorization", () => {
  it("accepts only active device tokens and safely rejects wrong values", () => {
    const active = new Set(["device-token-one", "device-token-two"]);
    expect(matchesMediaToken("device-token-one", active)).toBe(true);
    expect(matchesMediaToken("device-token-two", active)).toBe(true);
    expect(matchesMediaToken("device-token-three", active)).toBe(false);
    expect(matchesMediaToken("device-token-one-extra", active)).toBe(false);
    expect(matchesMediaToken("", active)).toBe(false);
    expect(matchesMediaToken("device-token-one", new Set())).toBe(false);
  });
});



describe("media request resource limits", () => {
  it("rejects an oversized declared Content-Length before buffering any body", async () => {
    const request = { headers: { "content-length": "11" } } as IncomingMessage;
    await expect(readBody(request, 10)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("enforces a total media-directory quota across distinct uploads", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "whale-media-quota-"));
    temporaryDirectories.push(root);
    const mediaDir = path.join(root, "media");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(mediaDir, { recursive: true });
    const tls = await loadOrCreateHostTlsIdentity(root);
    const store = { saveMedia: vi.fn(), getMedia: vi.fn() } as unknown as MessageStore;
    const server = new MediaHttpServer({
      tls, store, mediaDir, mediaMaxBytes: 5,
      authorize: (request) => request.headers.authorization === "Bearer device-token",
    });
    runningMediaServers.push(server);
    await server.start(0);
    const base = "https://127.0.0.1:" + server.port;
    const first = await fetchTls(base + "/upload", {
      method: "POST", headers: { Authorization: "Bearer device-token" }, body: Buffer.from("12345"),
    });
    expect(first.status).toBe(200);
    const second = await fetchTls(base + "/upload", {
      method: "POST", headers: { Authorization: "Bearer device-token" }, body: Buffer.from("x"),
    });
    expect(second.status).toBe(507);
    expect(store.saveMedia).toHaveBeenCalledTimes(1);
    const duplicate = await fetchTls(base + "/upload", {
      method: "POST", headers: { Authorization: "Bearer device-token" }, body: Buffer.from("12345"),
    });
    expect(duplicate.status).toBe(200);
    expect(store.saveMedia).toHaveBeenCalledTimes(2);
  });

  it("counts orphaned and interrupted temporary files against the total media quota", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "whale-media-orphan-quota-"));
    temporaryDirectories.push(root);
    const mediaDir = path.join(root, "media");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(path.join(mediaDir, "orphaned-media"), Buffer.from("123456"));
    writeFileSync(path.join(mediaDir, ".interrupted-upload.tmp"), Buffer.from("789"));
    const tls = await loadOrCreateHostTlsIdentity(root);
    const store = { saveMedia: vi.fn(), getMedia: vi.fn() } as unknown as MessageStore;
    const server = new MediaHttpServer({
      tls, store, mediaDir, mediaMaxBytes: 10,
      authorize: (request) => request.headers.authorization === "Bearer device-token",
    });
    runningMediaServers.push(server);
    await server.start(0);

    const response = await fetchTls(`https://127.0.0.1:${server.port}/upload`, {
      method: "POST",
      headers: { Authorization: "Bearer device-token" },
      body: Buffer.from("xy"),
    });
    expect(response.status).toBe(507);
    expect(store.saveMedia).not.toHaveBeenCalled();
    expect(readdirSync(mediaDir).sort()).toEqual([".interrupted-upload.tmp", "orphaned-media"]);
  });

  it("serializes concurrent saveMedia calls so the total quota cannot be exceeded", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "whale-media-concurrent-quota-"));
    temporaryDirectories.push(root);
    const mediaDir = path.join(root, "media");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(mediaDir, { recursive: true });
    const tls = await loadOrCreateHostTlsIdentity(root);
    const store = { saveMedia: vi.fn(), getMedia: vi.fn() } as unknown as MessageStore;
    const server = new MediaHttpServer({
      tls, store, mediaDir, mediaMaxBytes: 16,
      authorize: () => true,
    });

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => {
        const bytes = Buffer.from(String(index).padStart(8, "0"));
        return server.saveMedia(bytes, `concurrent-${index}.bin`, "application/octet-stream");
      }),
    );
    const accepted = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(accepted).toHaveLength(2);
    expect(rejected).toHaveLength(8);
    expect(readdirSync(mediaDir)).toHaveLength(2);
    expect(store.saveMedia).toHaveBeenCalledTimes(2);
  });

  it("serializes large uploads and returns a retryable response while one upload is active", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "whale-media-upload-limit-"));
    temporaryDirectories.push(root);
    const mediaDir = path.join(root, "media");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(mediaDir, { recursive: true });
    const tls = await loadOrCreateHostTlsIdentity(root);
    const store = { saveMedia: vi.fn(), getMedia: vi.fn() } as unknown as MessageStore;
    const server = new MediaHttpServer({
      tls,
      store,
      mediaDir,
      authorize: (request) => request.headers.authorization === "Bearer device-token",
    });
    runningMediaServers.push(server);
    await server.start(0);
    const base = `https://127.0.0.1:${server.port}`;

    const oversizedControl = await fetchTls(
      base + "/persona",
      { method: "POST", headers: { Authorization: "Bearer device-token" }, body: Buffer.alloc(128 * 1024 + 1) },
    );
    expect(oversizedControl.status).toBe(413);

    let finishFirstUpload: (() => void) | undefined;
    const firstUpload = new Promise<number>((resolve, reject) => {
      const request = httpsRequest(base + "/upload", {
        method: "POST",
        headers: { Authorization: "Bearer device-token" },
        rejectUnauthorized: false,
        servername: "whalechat.local",
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 500));
      });
      request.once("error", reject);
      request.write(Buffer.from("first-"));
      finishFirstUpload = () => request.end(Buffer.from("upload"));
    });

    // Wait until the first request has acquired the upload slot; do not rely
    // on a fixed sleep around TLS handshake scheduling.
    for (let attempt = 0; attempt < 200 && (server as any).activeUploads !== 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect((server as any).activeUploads).toBe(1);
    const busyResponses = await Promise.all(Array.from({ length: 12 }, () => fetchTls(
      base + "/upload",
      { method: "POST", headers: { Authorization: "Bearer device-token" }, body: Buffer.from("second") },
    )));
    expect(busyResponses.map((response) => response.status)).toEqual(Array(12).fill(503));
    expect(busyResponses.every((response) => response.headers.get("retry-after") === "2")).toBe(true);
    const busyBodies = await Promise.all(busyResponses.map((response) => response.json()));
    expect(busyBodies).toEqual(Array(12).fill({ error: "upload_busy" }));
    expect((server as any).activeUploads).toBe(1);
    finishFirstUpload?.();
    await expect(firstUpload).resolves.toBe(200);
    expect(store.saveMedia).toHaveBeenCalledTimes(1);
  });
});

describe("media HTTPS transport and authorization", () => {
  it("serves media only over the shared pinned TLS identity and requires a device token", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "whale-media-tls-"));
    temporaryDirectories.push(root);
    const mediaDir = path.join(root, "media");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(mediaDir, { recursive: true });
    const tls = await loadOrCreateHostTlsIdentity(root);
    const store = {
      saveMedia: vi.fn(),
      getMedia: vi.fn(),
    } as unknown as MessageStore;
    const server = new MediaHttpServer({
      tls,
      store,
      mediaDir,
      authorize: (request) => request.headers.authorization === "Bearer device-token",
    });
    runningMediaServers.push(server);
    await server.start(0);

    const bytes = Buffer.from("media payload");
    const record = await server.saveMedia(bytes, "private.bin", "application/octet-stream");
    expect(readdirSync(mediaDir)).toEqual([record.id]);
    vi.mocked(store.getMedia).mockReturnValue(record);
    const base = `https://127.0.0.1:${server.port}`;

    const denied = await fetchTls(`${base}/media/${record.id}`, {}, tls.fingerprint);
    expect(denied.status).toBe(401);

    const allowed = await fetchTls(
      `${base}/media/${record.id}`,
      { headers: { Authorization: "Bearer device-token" } },
      tls.fingerprint,
    );
    expect(allowed.status).toBe(200);
    expect(Buffer.from(await allowed.arrayBuffer())).toEqual(bytes);
    expect(allowed.headers.get("cache-control")).toBe("private, no-store");
  });
});
