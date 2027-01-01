import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MessageStore, MediaRecord } from "./store.js";
import { detectMediaMime, sanitizeMediaName } from "./media-server.js";

export class MediaStorageQuotaExceededError extends Error {
  constructor() { super("Media storage quota exceeded"); this.name = "MediaStorageQuotaExceededError"; }
}

export interface MediaStorageOptions {
  store: MessageStore;
  mediaDir: string;
  mediaMaxBytes?: number;
}

/**
 * Shared content-addressed media writer used by HTTP uploads and all Host-side
 * producers (link previews, generated assets and API operations). Its queue is
 * the single quota serialization boundary for every in-process writer.
 */
export class MediaStorage {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly options: MediaStorageOptions;

  constructor(options: MediaStorageOptions) {
    this.options = options;
  }

  private currentMediaBytes(): number {
    let total = 0;
    for (const entry of readdirSync(this.options.mediaDir, { withFileTypes: true })) {
      // Count regular files including orphaned and interrupted-upload content.
      // Never follow symlinks while calculating the quota.
      if (!entry.isFile()) continue;
      total += statSync(path.join(this.options.mediaDir, entry.name)).size;
    }
    return total;
  }

  async saveMedia(bytes: Buffer, name: string, _mime: string): Promise<MediaRecord> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const id = createHash("sha256").update(bytes).digest("hex");
      const file = path.join(this.options.mediaDir, id);
      if (!existsSync(file)) {
        const configured = this.options.mediaMaxBytes ?? Number(process.env.WHALE_MEDIA_MAX_BYTES ?? 10 * 1024 * 1024 * 1024);
        const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 10 * 1024 * 1024 * 1024;
        const used = this.currentMediaBytes();
        if (bytes.length > limit - used) throw new MediaStorageQuotaExceededError();
        // Publish only complete files under their final content ID.
        const temporary = path.join(this.options.mediaDir, "." + id + "." + randomUUID() + ".tmp");
        try {
          writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
          renameSync(temporary, file);
        } finally {
          try { unlinkSync(temporary); } catch { /* renamed or already cleaned */ }
        }
      }
      const record: MediaRecord = {
        id,
        name: sanitizeMediaName(name),
        mime: detectMediaMime(bytes),
        size: bytes.length,
      };
      this.options.store.saveMedia(record);
      return record;
    } finally {
      release();
    }
  }
}
