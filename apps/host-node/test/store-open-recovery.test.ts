import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { MessageStore } from "../src/store.js";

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

  it("rejects a corrupt database without leaving it unusable for recovery tooling", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-corrupt-db-"));
    const dbPath = path.join(dir, "host.sqlite");
    writeFileSync(dbPath, "this is not a sqlite database");

    try {
      expect(() => MessageStore.open(dbPath)).toThrow();
      // Recovery tooling must still be able to move the corrupt file aside and
      // create a fresh database at the original path after open() has failed.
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
});
