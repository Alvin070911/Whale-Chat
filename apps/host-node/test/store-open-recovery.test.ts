import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { Worker } from "node:worker_threads";

import { MessageStore } from "../src/store.js";
import { HostService, type HostServiceOptions } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { all(): Array<Record<string, unknown>>; get(): Record<string, unknown> | undefined };
    close(): void;
  };
};

describe("MessageStore open and schema recovery", () => {
  it("rolls back every schema change when a legacy schema migration fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-migration-rollback-"));
    const dbPath = path.join(dir, "host.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE diaries (date TEXT PRIMARY KEY, created_at INTEGER NOT NULL)");
    legacy.exec("INSERT INTO diaries(date, created_at) VALUES('2026-12-31', 1)");
    legacy.close();

    try {
      expect(() => MessageStore.open(dbPath)).toThrow(/no such column: text/i);

      const verify = new DatabaseSync(dbPath);
      try {
        const tables = verify.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('diaries', 'diaries_legacy', 'messages') ORDER BY name",
        ).all() as Array<{ name: string }>;
        expect(tables.map((row) => row.name)).toEqual(["diaries"]);
        const columns = verify.prepare("PRAGMA table_info(diaries)").all() as Array<{ name: string }>;
        expect(columns.map((row) => row.name)).toEqual(["date", "created_at"]);
        expect(verify.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        verify.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a corrupt database and allows recovery tooling to replace it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-corrupt-db-"));
    const dbPath = path.join(dir, "host.sqlite");
    writeFileSync(dbPath, "this is not a sqlite database");

    try {
      expect(() => MessageStore.open(dbPath)).toThrow();
      const corruptPath = path.join(dir, "host.corrupt");
      renameSync(dbPath, corruptPath);
      const fresh = new DatabaseSync(dbPath);
      try {
        fresh.exec("CREATE TABLE recovery_probe (id INTEGER PRIMARY KEY)");
        expect(fresh.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        fresh.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a competing SQLite connection holding BEGIN IMMEDIATE", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-busy-timeout-"));
    const dbPath = path.join(dir, "host.sqlite");
    const store = MessageStore.open(dbPath);
    const worker = new Worker(new URL("./fixtures/sqlite-lock-worker.mjs", import.meta.url), {
      workerData: { dbPath, holdMs: 400 },
    });
    let lockedResolve!: () => void;
    let releasedResolve!: () => void;
    let failed!: (error: Error) => void;
    const locked = new Promise<void>((resolve) => { lockedResolve = resolve; });
    const released = new Promise<void>((resolve) => { releasedResolve = resolve; });
    const failure = new Promise<never>((_, reject) => { failed = reject; });
    worker.on("message", (message: { locked?: boolean; released?: boolean; error?: string }) => {
      if (message.locked) lockedResolve();
      if (message.released) releasedResolve();
      if (message.error) failed(new Error(message.error));
    });
    worker.once("error", failed);

    try {
      await Promise.race([locked, failure]);
      const started = Date.now();
      store.transaction(() => store.setMeta("busy_timeout_probe", "committed"));
      const waitedMs = Date.now() - started;
      expect(waitedMs).toBeGreaterThanOrEqual(250);
      await Promise.race([released, failure]);
      expect(store.getMeta("busy_timeout_probe")).toBe("committed");
    } finally {
      await worker.terminate().catch(() => 0);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  it("closes the store when HostService construction fails after opening SQLite", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-host-constructor-failure-"));
    const paths = resolvePaths(dir);
    const options = Object.defineProperty({}, "linkPreviewFetch", {
      get() { throw new Error("forced constructor failure"); },
    }) as HostServiceOptions;
    try {
      expect(() => new HostService(paths, options)).toThrow("forced constructor failure");
      const reopened = MessageStore.open(paths.dbPath);
      try {
        expect(reopened.integrityCheck()).toBe("ok");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
