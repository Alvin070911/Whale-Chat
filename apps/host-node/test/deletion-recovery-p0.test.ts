import { copyFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Worker } from "node:worker_threads";

import { MessageStore } from "../src/store.js";

const peer = (deviceId: string) => ({
  deviceId,
  name: deviceId,
  publicKeyBase64: "test-key-" + deviceId,
  pairedAt: Date.now(),
});

describe("P0 deletion generation and sequence fence", () => {
  it("persists generation and a contiguous ordered delete/restore event stream", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-generation-"));
    const dbPath = path.join(dir, "host.sqlite");
    try {
      const first = MessageStore.open(dbPath);
      const initial = first.deletionLedgerState();
      first.recordDeletion("message-a");
      first.recordDeletion("message-b");
      first.recordDeletion("message-b"); // A retry is idempotent and allocates no new sequence.
      first.forgetDeletion("message-a");
      const events = first.deletionEventsAfter(0, 20);
      expect(events.map((event) => [event.sequence, event.messageId, event.action])).toEqual([
        [1, "message-a", "deleted"],
        [2, "message-b", "deleted"],
        [3, "message-a", "restored"],
      ]);
      expect(first.deletionLedgerState()).toEqual({
        generation: initial.generation,
        currentSequence: 3,
        compactedThrough: 0,
      });
      first.close();

      const reopened = MessageStore.open(dbPath);
      try {
        expect(reopened.deletionLedgerState()).toEqual({
          generation: initial.generation,
          currentSequence: 3,
          compactedThrough: 0,
        });
        expect(reopened.deletionEventsAfter(1, 1).map((event) => event.sequence)).toEqual([2]);
        expect(reopened.hasDeletion("message-a")).toBe(false);
        expect(reopened.hasDeletion("message-b")).toBe(true);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects forged, stale, regressing and undelivered cursors; offline devices hold the safe fence", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-cursors-"));
    const dbPath = path.join(dir, "host.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("online"));
      store.savePeer(peer("offline"));
      ["a", "b", "c"].forEach((id) => store.recordDeletion(id));
      const { generation, currentSequence } = store.deletionLedgerState();

      expect(store.validateDeletionCursor("online", generation, 0)).toEqual({ valid: true, reason: "ok" });
      expect(store.markDeletionEventsDelivered("online", generation, 2)).toBe(true);
      expect(store.acknowledgeDeletionCursor("online", generation, 2)).toBe(true);
      expect(store.acknowledgeDeletionCursor("online", generation, 3)).toBe(false);
      expect(store.acknowledgeDeletionCursor("online", "old-generation", 2)).toBe(false);
      expect(store.acknowledgeDeletionCursor("online", generation, 1)).toBe(false);
      expect(store.validateDeletionCursor("online", generation, 3)).toEqual({ valid: false, reason: "ahead-of-ack" });
      expect(store.validateDeletionCursor("online", generation, 1)).toEqual({ valid: false, reason: "stale-cursor" });
      expect(store.validateDeletionCursor("online", "forged-generation", 0)).toEqual({
        valid: false,
        reason: "generation-mismatch",
      });
      expect(store.markDeletionEventsDelivered("online", generation, currentSequence + 1)).toBe(false);
      expect(store.deletionCompactionCandidate()).toBe(0);

      expect(store.markDeletionEventsDelivered("offline", generation, currentSequence)).toBe(true);
      expect(store.acknowledgeDeletionCursor("offline", generation, currentSequence)).toBe(true);
      expect(store.deletionCompactionCandidate()).toBe(2);

      // Re-pairing creates a new device ID / epoch and cannot inherit an old cursor.
      store.savePeer(peer("new-epoch"));
      expect(store.validateDeletionCursor("new-epoch", generation, 2)).toEqual({
        valid: false,
        reason: "ahead-of-ack",
      });
      expect(store.deletionCompactionCandidate()).toBe(0);
      store.removePeer("new-epoch");
      expect(store.deletionCompactionCandidate()).toBe(2);
      store.removePeer("offline");
      expect(store.deletionCompactionCandidate()).toBe(2);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("concurrent delete/restore and ACK operations keep event sequences gap-free", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-races-"));
    const dbPath = path.join(dir, "host.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("device-a"));
      store.savePeer(peer("device-b"));
      const work = Array.from({ length: 64 }, (_, index) => Promise.resolve().then(() => {
        const id = "race-" + index;
        store.recordDeletion(id);
        if (index % 2 === 0) store.forgetDeletion(id);
      }));
      await Promise.all(work);
      const { generation, currentSequence } = store.deletionLedgerState();
      const events = store.deletionEventsAfter(0, 200);
      expect(events.map((event) => event.sequence)).toEqual(
        Array.from({ length: currentSequence }, (_, index) => index + 1),
      );
      expect(events).toHaveLength(96); // 64 deletes + 32 restores.
      expect(store.markDeletionEventsDelivered("device-a", generation, currentSequence)).toBe(true);
      expect(store.markDeletionEventsDelivered("device-b", generation, currentSequence)).toBe(true);
      expect(store.acknowledgeDeletionCursor("device-a", generation, currentSequence)).toBe(true);
      expect(store.acknowledgeDeletionCursor("device-b", generation, currentSequence)).toBe(true);
      expect(store.deletionCompactionCandidate()).toBe(currentSequence);
      for (let index = 0; index < 64; index += 1) {
        expect(store.hasDeletion("race-" + index)).toBe(index % 2 === 1);
      }
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("concurrent delete, per-device ACK, undo and a new deletion preserve the independent delivery ledger", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-ack-race-"));
    const dbPath = path.join(dir, "host.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("ack-a"));
      store.savePeer(peer("ack-b"));
      const ids = Array.from({ length: 48 }, (_, index) => "ack-race-" + index);
      ids.forEach((id) => store.recordDeletion(id));

      await Promise.all([
        Promise.resolve().then(() => store.acknowledgeDeletions("ack-a", ids)),
        Promise.resolve().then(() => store.acknowledgeDeletions("ack-b", ids.slice(0, 24))),
        Promise.resolve().then(() => store.forgetDeletion("ack-race-0")),
        Promise.resolve().then(() => store.recordDeletion("arrived-during-ack")),
        Promise.resolve().then(() => store.acknowledgeDeletions("ack-b", ids.slice(24))),
      ]);

      expect(store.hasDeletion("ack-race-0")).toBe(false);
      expect(store.hasDeletion("ack-race-1")).toBe(true);
      expect(store.hasDeletion("arrived-during-ack")).toBe(true);
      expect(store.deletedMessageIds("ack-a")).toContain("arrived-during-ack");
      expect(store.deletedMessageIds("ack-b")).toContain("arrived-during-ack");
      const state = store.deletionLedgerState();
      const events = store.deletionEventsAfter(0, 200);
      expect(events.map((event) => event.sequence)).toEqual(
        Array.from({ length: state.currentSequence }, (_, index) => index + 1),
      );
      expect(events.filter((event) => event.messageId === "ack-race-0").map((event) => event.action))
        .toEqual(["deleted", "restored"]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detected database rollback rotates the generation and rebuilds a contiguous snapshot sequence", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-epoch-rotate-"));
    const dbPath = path.join(dir, "host.sqlite");
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("restore-device"));
      store.recordDeletion("restore-a");
      store.recordDeletion("restore-b");
      store.forgetDeletion("restore-a");
      const before = store.deletionLedgerState();
      expect(before.currentSequence).toBe(3);
      expect(store.markDeletionEventsDelivered("restore-device", before.generation, before.currentSequence)).toBe(true);
      expect(store.acknowledgeDeletionCursor("restore-device", before.generation, before.currentSequence)).toBe(true);

      const after = store.rotateDeletionGenerationForRestore();
      expect(after.generation).not.toBe(before.generation);
      expect(after.currentSequence).toBe(1);
      expect(after.compactedThrough).toBe(0);
      expect(store.hasDeletion("restore-a")).toBe(false);
      expect(store.hasDeletion("restore-b")).toBe(true);
      expect(store.deletionEventsAfter(0, 10).map((event) => [event.sequence, event.messageId, event.action]))
        .toEqual([[1, "restore-b", "deleted"]]);
      expect(store.validateDeletionCursor("restore-device", before.generation, 3)).toEqual({
        valid: false,
        reason: "generation-mismatch",
      });
      expect(store.validateDeletionCursor("restore-device", after.generation, 0)).toEqual({
        valid: true,
        reason: "ok",
      });
      expect(store.deletionCompactionCandidate()).toBe(0);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backup restore preserves generation, deletion events, durable cursor and permanent IDs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-deletion-backup-"));
    const dbPath = path.join(dir, "host.sqlite");
    const backupDir = path.join(dir, "backups");
    try {
      const store = MessageStore.open(dbPath);
      store.savePeer(peer("backup-device"));
      store.recordDeletion("before-backup");
      const state = store.deletionLedgerState();
      expect(store.markDeletionEventsDelivered("backup-device", state.generation, state.currentSequence)).toBe(true);
      expect(store.acknowledgeDeletionCursor("backup-device", state.generation, state.currentSequence)).toBe(true);
      const backup = store.backupTo(backupDir, 7, 0);
      expect(backup).not.toBeNull();

      // Simulate post-backup writes, then restore the captured database image.
      store.recordDeletion("after-backup");
      store.close();
      copyFileSync(backup!.file, dbPath);

      const restored = MessageStore.open(dbPath);
      try {
        expect(restored.deletionLedgerState()).toEqual(state);
        expect(restored.hasDeletion("before-backup")).toBe(true);
        expect(restored.hasDeletion("after-backup")).toBe(false);
        expect(restored.validateDeletionCursor("backup-device", state.generation, state.currentSequence)).toEqual({
          valid: true,
          reason: "ok",
        });
        expect(restored.deletionEventsAfter(0, 10).map((event) => event.messageId)).toEqual(["before-backup"]);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rolls back a failed nested transaction without discarding the outer transaction", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-nested-transactions-"));
    const store = MessageStore.open(path.join(dir, "host.sqlite"));
    try {
      store.transaction(() => {
        store.setMeta("outer_before", "kept");
        try {
          store.transaction(() => {
            store.setMeta("inner_only", "rolled-back");
            throw new Error("nested failure");
          });
        } catch (error) {
          expect((error as Error).message).toBe("nested failure");
        }
        store.setMeta("outer_after", "kept");
      });
      expect(store.getMeta("outer_before")).toBe("kept");
      expect(store.getMeta("inner_only")).toBeNull();
      expect(store.getMeta("outer_after")).toBe("kept");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent deletion writers across independent SQLite connections", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-multi-connection-ledger-"));
    const dbPath = path.join(dir, "host.sqlite");
    const store = MessageStore.open(dbPath);
    const workerCount = 4;
    const iterations = 40;
    const shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
    const workers: { worker: Worker; ready: Promise<void>; done: Promise<void>; failure: Promise<never>; exit: Promise<number> }[] = [];
    try {
      for (let workerId = 0; workerId < workerCount; workerId += 1) {
        const deviceId = "worker-device-" + workerId;
        store.savePeer(peer(deviceId));
        const worker = new Worker(new URL("./fixtures/deletion-ledger-worker.mjs", import.meta.url), {
          workerData: { dbPath, deviceId, workerId, iterations, shared: shared.buffer },
        });
        let readyResolve!: () => void;
        let doneResolve!: () => void;
        let fail!: (error: Error) => void;
        const ready = new Promise<void>((resolve) => {
          readyResolve = resolve;
        });
        const done = new Promise<void>((resolve) => {
          doneResolve = resolve;
        });
        const failure = new Promise<never>((_, reject) => {
          fail = reject;
        });
        const exit = new Promise<number>((resolve) => worker.once("exit", resolve));
        worker.on("message", (message: { ready?: boolean; done?: boolean; error?: string }) => {
          if (message.ready) readyResolve();
          if (message.done) doneResolve();
          if (message.error) fail(new Error(message.error));
        });
        worker.once("error", fail);
        workers.push({ worker, ready, done, failure, exit });
        await Promise.race([ready, failure]);
      }

      Atomics.store(shared, 1, 1);
      Atomics.notify(shared, 1, workerCount);
      await Promise.all(workers.map(({ done, failure }) => Promise.race([done, failure])));
      const exitCodes = await Promise.all(workers.map(({ exit }) => exit));
      expect(exitCodes).toEqual(Array(workerCount).fill(0));

      const state = store.deletionLedgerState();
      const events = store.deletionEventsAfter(0, workerCount * iterations * 2);
      expect(state.currentSequence).toBe(workerCount * iterations * 3 / 2);
      expect(events).toHaveLength(state.currentSequence);
      expect(events.map((event) => event.sequence)).toEqual(
        Array.from({ length: state.currentSequence }, (_, index) => index + 1),
      );
      for (let workerId = 0; workerId < workerCount; workerId += 1) {
        const deviceId = "worker-device-" + workerId;
        expect(store.markDeletionEventsDelivered(deviceId, state.generation, state.currentSequence)).toBe(true);
        expect(store.acknowledgeDeletionCursor(deviceId, state.generation, state.currentSequence)).toBe(true);
      }
      expect(store.deletionCompactionCandidate()).toBe(state.currentSequence);
      for (let workerId = 0; workerId < workerCount; workerId += 1) {
        for (let index = 0; index < iterations; index += 1) {
          expect(store.hasDeletion("worker-" + workerId + "-" + index)).toBe(index % 2 === 1);
        }
      }
    } finally {
      await Promise.all(workers.map(({ worker }) => worker.terminate().catch(() => 0)));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a consistent backup while another SQLite connection writes to WAL", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-concurrent-backup-"));
    const dbPath = path.join(dir, "host.sqlite");
    const backupDir = path.join(dir, "backups");
    const store = MessageStore.open(dbPath);
    store.savePeer(peer("backup-worker"));
    const shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2));
    const worker = new Worker(new URL("./fixtures/deletion-ledger-worker.mjs", import.meta.url), {
      workerData: { dbPath, deviceId: "backup-worker", workerId: "backup", iterations: 40, shared: shared.buffer },
    });
    let readyResolve!: () => void;
    let doneResolve!: () => void;
    let fail!: (error: Error) => void;
    const ready = new Promise<void>((resolve) => { readyResolve = resolve; });
    const done = new Promise<void>((resolve) => { doneResolve = resolve; });
    const failure = new Promise<never>((_, reject) => { fail = reject; });
    const exit = new Promise<number>((resolve) => worker.once("exit", resolve));
    let snapshot: MessageStore | null = null;
    worker.on("message", (message: { ready?: boolean; done?: boolean; error?: string }) => {
      if (message.ready) readyResolve();
      if (message.done) doneResolve();
      if (message.error) fail(new Error(message.error));
    });
    worker.once("error", fail);
    try {
      await Promise.race([ready, failure]);
      Atomics.store(shared, 1, 1);
      Atomics.notify(shared, 1, 1);
      const backup = store.backupTo(backupDir, 7, 0);
      expect(backup).not.toBeNull();
      await Promise.race([done, failure]);
      expect(await exit).toBe(0);

      snapshot = MessageStore.open(backup!.file);
      expect(snapshot.integrityCheck()).toBe("ok");
      const state = snapshot.deletionLedgerState();
      const events = snapshot.deletionEventsAfter(0, 1000);
      expect(events.map((event) => event.sequence)).toEqual(
        Array.from({ length: state.currentSequence }, (_, index) => index + 1),
      );
      const latestAction = new Map<string, string>();
      for (const event of events) latestAction.set(event.messageId, event.action);
      for (const [id, action] of latestAction) {
        expect(snapshot.hasDeletion(id)).toBe(action === "deleted");
      }
    } finally {
      await worker.terminate().catch(() => 0);
      snapshot?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
