import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import {
  MessageStatus, WhaleMessage, messageFromJson, messageToJson, toMessageStatus,
} from "@whale/protocol";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { CalendarAuthor, CalendarKind, CalendarRepeat, CalendarRow } from "./calendar.js";

export interface Peer {
  deviceId: string;
  name: string;
  publicKeyBase64: string;
  pairedAt: number;
}

export interface SpaceComment {
  id: string;
  author: string;
  text: string;
  createdAt: number;
}

export interface SpaceMoment {
  id: string;
  author: string;
  text: string;
  images: string[];
  createdAt: number;
  likes: string[];
  comments: SpaceComment[];
}

export interface SpacePhoto {
  id: string;
  mediaId: string;
  caption: string;
  album: string;
  createdAt: number;
}

export interface SpaceNote {
  id: string;
  author: string;
  text: string;
  createdAt: number;
  /** 回复的是哪条留言（可选） */
  replyTo?: string;
}

export interface MediaRecord {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** 一条消息的译文（按 message_id + lang 存档；同一条消息可存多个目标语言的历史版本）。 */
export interface TranslationRow {
  messageId: string;
  chatId: string;
  lang: string;
  text: string;
  sourceLang: string;
  createdAt: number;
}

type Row = Record<string, unknown>;

// 用 require 取 node:sqlite：vite/vitest 的内置模块表里还没有它，静态 import 会被当成包去解析。
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = InstanceType<typeof DatabaseSync>;

/** 用户上传的自定义装饰条目。 */
export interface CustomDecoRow {
  id: string;
  kind: "bubble" | "frame" | "background" | "pendant";
  name: string;
  mediaId: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

/** 日记里的一个附件（图片 / 表情包 / 文件）。 */
export interface DiaryMedia {
  mediaId: string;
  kind: "image" | "sticker" | "file" | "video";
  name?: string;
  size?: number;
}

/** 日记：两个人各写各的，一天可以有多条。 */
export interface DiaryRow {
  id: string;
  date: string;
  author: "dsh" | "pc" | string;
  text: string;
  /** 当天心情：一个短词（开心/平静/累…），空字符串表示没记 */
  mood: string;
  media: DiaryMedia[];
  createdAt: number;
}

/** diaries 表里读出来的原始行。 */
type DiaryRowRaw = {
  id: string;
  date: string;
  author: string;
  text: string;
  media: string;
  mood?: string;
  created_at: number;
};

/** diaries 行 → 对象；media 是 JSON，坏数据当空数组。 */
function diaryRow(row: {
  id: string;
  date: string;
  author: string;
  text: string;
  media: string;
  mood?: string;
  created_at: number;
}): DiaryRow {
  let media: DiaryMedia[] = [];
  try {
    const parsed = JSON.parse(row.media || "[]");
    if (Array.isArray(parsed)) {
      media = parsed.filter((item) => item && typeof item.mediaId === "string");
    }
  } catch {
    media = [];
  }
  return {
    id: row.id,
    date: row.date,
    author: row.author === "pc" ? "pc" : "dsh",
    text: row.text,
    mood: typeof row.mood === "string" ? row.mood : "",
    media,
    createdAt: row.created_at,
  };
}

function parseMembers(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function text(row: Row, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function nullableText(row: Row, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function int(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return 0;
}

function nullableInt(row: Row, key: string): number | undefined {
  const value = row[key];
  if (typeof value === "number" && value > 0) return value;
  if (typeof value === "bigint" && value > 0) return Number(value);
  return undefined;
}

// ---------- 日历行映射 ----------

const CALENDAR_KINDS: CalendarKind[] = ["event", "task", "reminder"];
const CALENDAR_REPEATS: CalendarRepeat[] = ["none", "daily", "weekly", "monthly"];
const CALENDAR_AUTHORS: CalendarAuthor[] = ["pc", "mobile", "dsh"];

/** 可空字符串列：空串也当 null，避免老数据/手改数据把空日期当成有效日期。 */
function nullableStr(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 可空整数列：null/undefined 保留 null（0 不是有效的提醒时间，但别把它吞成 null）。 */
function nullableNum(row: Row, key: string): number | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function calendarRowFromDb(row: Row): CalendarRow {
  const kind = text(row, "kind");
  const repeat = text(row, "repeat");
  const author = text(row, "author");
  return {
    id: text(row, "id"),
    seriesId: nullableStr(row, "series_id"),
    kind: (CALENDAR_KINDS.includes(kind as CalendarKind) ? kind : "event") as CalendarKind,
    title: text(row, "title"),
    note: text(row, "note"),
    date: nullableStr(row, "date"),
    startTime: nullableStr(row, "start_time"),
    endTime: nullableStr(row, "end_time"),
    remindBefore: int(row, "remind_before"),
    remindAt: nullableNum(row, "remind_at"),
    repeat: (CALENDAR_REPEATS.includes(repeat as CalendarRepeat) ? repeat : "none") as CalendarRepeat,
    anchorDate: nullableStr(row, "anchor_date"),
    done: int(row, "done") !== 0,
    doneAt: nullableNum(row, "done_at"),
    remindedAt: nullableNum(row, "reminded_at"),
    snoozeUntil: nullableNum(row, "snooze_until"),
    author: (CALENDAR_AUTHORS.includes(author as CalendarAuthor) ? author : "pc") as CalendarAuthor,
    createdAt: int(row, "created_at"),
    updatedAt: int(row, "updated_at"),
  };
}

/** 对外字段名 → SQLite 列名（PATCH 只更新传了的字段）。 */
const CALENDAR_COLUMNS: Record<string, string> = {
  seriesId: "series_id",
  kind: "kind",
  title: "title",
  note: "note",
  date: "date",
  startTime: "start_time",
  endTime: "end_time",
  remindBefore: "remind_before",
  remindAt: "remind_at",
  repeat: "repeat",
  anchorDate: "anchor_date",
  done: "done",
  doneAt: "done_at",
  remindedAt: "reminded_at",
  snoozeUntil: "snooze_until",
  author: "author",
  updatedAt: "updated_at",
};

/** 会话里存的 JSON 单元格：解析失败一律当没填。 */
function parseJsonCell(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseBehaviorCell(raw: unknown): { behavior?: Record<string, number | undefined> } | null {
  const value = parseJsonCell(raw);
  if (!value) return null;
  const numbers: Record<string, number> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "number" && Number.isFinite(item)) numbers[key] = item;
  }
  return Object.keys(numbers).length ? { behavior: numbers } : null;
}

function parseVoiceCell(raw: unknown): { voice?: { mode?: "rvc" | "gpt"; id?: string; coverId?: string } } | null {
  const value = parseJsonCell(raw);
  if (!value) return null;
  const voice: { mode?: "rvc" | "gpt"; id?: string; coverId?: string } = {};
  if (value.mode === "rvc" || value.mode === "gpt") voice.mode = value.mode;
  if (typeof value.id === "string" && value.id.trim()) voice.id = value.id.trim();
  if (typeof value.coverId === "string" && value.coverId.trim()) voice.coverId = value.coverId.trim();
  return Object.keys(voice).length ? { voice } : null;
}

/** SQLite 存储：消息、会话、配对设备、媒体索引。表结构与 Flutter 版一致。 */
export class MessageStore {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly dbPath: string,
  ) {}

  /** 事务嵌套深度：calendar 的系列写操作会包一层事务，内部再调用 insert/update 不会重复 BEGIN。 */
  private txDepth = 0;

  static open(dbPath: string): MessageStore {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      // Migrations are serialized across processes and committed as one unit. If any
      // migration fails, rollback the schema/data changes and close this connection.
      db.exec("PRAGMA busy_timeout = 10000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("BEGIN IMMEDIATE;");
      const addColumnIfMissing = (table: string, column: string, definition: string): void => {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!exists) return;
        const columns = db.prepare("PRAGMA table_info(" + JSON.stringify(table) + ")").all() as { name: string }[];
        if (!columns.some((item) => item.name === column)) {
          db.exec("ALTER TABLE " + JSON.stringify(table) + " ADD COLUMN " + definition);
        }
      };
    // Wait for other host processes/workers holding SQLite write locks instead of failing immediately.
    db.exec("PRAGMA busy_timeout = 10000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        ts INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        reply_to TEXT,
        status TEXT NOT NULL,
        local_path TEXT
      );
    `);
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq);");
    // Keep the sync cursor independent from message rows so deleting the newest message cannot rewind it.
    db.exec("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);");
    db.exec(
      "INSERT INTO app_meta(key, value) VALUES('message_seq', COALESCE((SELECT MAX(seq) FROM messages), 0)) " +
        "ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)",
    );
    db.exec("UPDATE messages SET chat_id = 'chat' WHERE chat_id = 'main'");
    addColumnIfMissing("messages", "reasoning", "reasoning TEXT");
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        members TEXT NOT NULL DEFAULT '[]',
      announce TEXT NOT NULL DEFAULT ''
      );
    `);
    addColumnIfMissing("messages", "sender_id", "sender_id TEXT");
    addColumnIfMissing("messages", "edited_at", "edited_at INTEGER");
    addColumnIfMissing("conversations", "announce", "announce TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "members", "members TEXT NOT NULL DEFAULT '[]'");
    // 本对话自己的设置（拟人行为 / 音色）：空 = 跟随全局
    addColumnIfMissing("conversations", "behavior", "behavior TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "voice", "voice TEXT NOT NULL DEFAULT ''");
    // v1.4 本对话设置：人格卡 / 对方语言 / 关系 / 对方头像 / 自动翻译
    addColumnIfMissing("conversations", "persona", "persona TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "language", "language TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "relationship", "relationship TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "avatar_media_id", "avatar_media_id TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing("conversations", "auto_translate", "auto_translate INTEGER NOT NULL DEFAULT 1");
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_translations (
        message_id TEXT NOT NULL,
        lang TEXT NOT NULL,
        text TEXT NOT NULL,
        source_lang TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (message_id, lang)
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_acks (
        message_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        status TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (message_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS peers (
        device_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        paired_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_hello_nonces (
        device_id TEXT NOT NULL,
        nonce_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, nonce_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_device_hello_nonces_created
        ON device_hello_nonces(created_at);
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL
      );
    `);
    // ---- 空间：说说 / 相册 / 留言 ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS moments (
        id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        images TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `);
    db.exec("CREATE INDEX IF NOT EXISTS idx_moments_time ON moments(created_at);");
    db.exec(`
      CREATE TABLE IF NOT EXISTS moment_likes (
        moment_id TEXT NOT NULL,
        author TEXT NOT NULL,
        PRIMARY KEY (moment_id, author)
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS space_visits (
  id TEXT PRIMARY KEY,
  visitor TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_time ON space_visits(created_at);
CREATE TABLE IF NOT EXISTS moment_comments (
        id TEXT PRIMARY KEY,
        moment_id TEXT NOT NULL,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    db.exec("CREATE INDEX IF NOT EXISTS idx_comments_moment ON moment_comments(moment_id);");
    db.exec(`
      CREATE TABLE IF NOT EXISTS photos (
        id TEXT PRIMARY KEY,
        media_id TEXT NOT NULL,
        caption TEXT NOT NULL DEFAULT '',
        album TEXT NOT NULL DEFAULT '默认',
        created_at INTEGER NOT NULL
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS guestbook (
        id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    addColumnIfMissing("guestbook", "reply_to", "reply_to TEXT");
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    // Durable deletion tombstones must not be truncated: an offline peer may miss
    // more than 500 deletions before it reconnects.
    db.exec("CREATE TABLE IF NOT EXISTS deleted_messages (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL)");
    // Keep a compact permanent idempotency ledger after delivery ACKs are collected.
    // This prevents a delayed retry from resurrecting a message whose delivery tombstone was ACKed.
    db.exec("CREATE TABLE IF NOT EXISTS deleted_message_ids (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL)");
    // Track deletion delivery per paired device: one phone must not ACK another phone's tombstones.
    db.exec("CREATE TABLE IF NOT EXISTS deletion_acks (message_id TEXT NOT NULL, device_id TEXT NOT NULL, PRIMARY KEY (message_id, device_id))");
    const legacyDeleted = db.prepare("SELECT value FROM meta WHERE key = 'deleted_ids'").get();
    if (legacyDeleted) {
      try {
        const ids = JSON.parse(text(legacyDeleted, "value"));
        if (Array.isArray(ids)) {
          const insertDeleted = db.prepare("INSERT OR IGNORE INTO deleted_messages(id, deleted_at) VALUES(?, ?)");
          ids.forEach((id, index) => {
            if (typeof id === "string" && id.length > 0) insertDeleted.run(id, Date.now() + index);
          });
        }
      } catch {
        // Ignore malformed legacy metadata; new tombstones use the dedicated table.
      }
      db.prepare("DELETE FROM meta WHERE key = 'deleted_ids'").run();
    }
    db.exec("INSERT OR IGNORE INTO deleted_message_ids(id, deleted_at) SELECT id, deleted_at FROM deleted_messages");
    // Ordered deletion events provide a durable generation/sequence checkpoint.
    // The permanent ID ledger remains authoritative; this log is not compacted yet.
    db.exec(`
      CREATE TABLE IF NOT EXISTS deletion_events (
        seq INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('deleted', 'restored')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_deletion_events_message ON deletion_events(message_id, seq);
      CREATE TABLE IF NOT EXISTS deletion_devices (
        device_id TEXT PRIMARY KEY,
        generation TEXT NOT NULL,
        acknowledged_seq INTEGER NOT NULL DEFAULT 0,
        delivered_seq INTEGER NOT NULL DEFAULT 0
      );
    `);
    const generationRow = db.prepare("SELECT value FROM meta WHERE key = 'deletion_generation'").get() as Row | undefined;
    if (!generationRow) {
      db.prepare("INSERT INTO meta(key, value) VALUES('deletion_generation', ?)").run(randomUUID());
    }
    const sequenceRow = db.prepare("SELECT value FROM meta WHERE key = 'deletion_sequence'").get() as Row | undefined;
    if (!sequenceRow) db.prepare("INSERT INTO meta(key, value) VALUES('deletion_sequence', '0')").run();
    const fenceRow = db.prepare("SELECT value FROM meta WHERE key = 'deletion_compacted_through'").get() as Row | undefined;
    if (!fenceRow) db.prepare("INSERT INTO meta(key, value) VALUES('deletion_compacted_through', '0')").run();
    const eventSchemaRow = db.prepare("SELECT value FROM meta WHERE key = 'deletion_event_schema'").get() as Row | undefined;
    if (!eventSchemaRow) {
      // Backfill the currently active legacy IDs exactly once. Historical IDs remain
      // protected by deleted_message_ids; no TTL or automatic compaction is enabled.
      const existingSequenceRow = db.prepare(
        "SELECT value FROM meta WHERE key = 'deletion_sequence'",
      ).get() as { value: string } | undefined;
      let sequence = existingSequenceRow ? Number(existingSequenceRow.value) : 0;
      if (!Number.isSafeInteger(sequence) || sequence < 0) {
        throw new Error("invalid persisted deletion sequence");
      }
      const insertEvent = db.prepare(
        "INSERT OR IGNORE INTO deletion_events(seq, message_id, action, created_at) VALUES(?, ?, 'deleted', ?)",
      );
      const legacyRows = db.prepare(
        "SELECT id, deleted_at FROM deleted_message_ids ORDER BY deleted_at ASC, rowid ASC",
      ).all() as Row[];
      for (const row of legacyRows) {
        sequence += 1;
        insertEvent.run(sequence, text(row, "id"), int(row, "deleted_at"));
      }
      db.prepare("UPDATE meta SET value = ? WHERE key = 'deletion_sequence'").run(String(sequence));
      db.prepare("INSERT INTO meta(key, value) VALUES('deletion_event_schema', '1')").run();
    }
    const currentGeneration = String(
      (db.prepare("SELECT value FROM meta WHERE key = 'deletion_generation'").get() as { value: string }).value,
    );
    db.prepare(
      "INSERT OR IGNORE INTO deletion_devices(device_id, generation, acknowledged_seq, delivered_seq) " +
      "SELECT device_id, ?, 0, 0 FROM peers",
    ).run(currentGeneration);
    db.exec(`
      CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      media_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deco_custom (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      media_id TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS avatars (
        owner_id TEXT PRIMARY KEY,
        media_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS decorations (
        owner_id TEXT PRIMARY KEY,
        selection TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // 老版本一天只能一篇（date 主键）；新版按作者分开写，先把老表迁过来
    const diaryColumns = (db.prepare("PRAGMA table_info(diaries)").all() as { name: string }[]).map((row) => row.name);
    if (diaryColumns.length > 0 && !diaryColumns.includes("id")) {
      db.exec("ALTER TABLE diaries RENAME TO diaries_legacy;");
      db.exec(`
        CREATE TABLE diaries (
          id TEXT PRIMARY KEY,
          date TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT 'dsh',
          text TEXT NOT NULL,
          media TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL
        );
      `);
      db.exec(
        "INSERT INTO diaries(id, date, author, text, media, created_at) " +
          "SELECT 'diary_' || date, date, 'dsh', text, '[]', created_at FROM diaries_legacy",
      );
      db.exec("DROP TABLE diaries_legacy;");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS diaries (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT 'dsh',
        text TEXT NOT NULL,
        media TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `);
    // 每天的心情：老库没有这一列就补上（空 = 没记）
    addColumnIfMissing("diaries", "mood", "mood TEXT NOT NULL DEFAULT ''");
    db.exec("CREATE INDEX IF NOT EXISTS idx_diaries_date ON diaries(date);");
    // ---- 日历 / 任务 / 提醒 ----
    // 老库自动补表：只新增，不动已有表的数据
    db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_items (
        id TEXT PRIMARY KEY,
        series_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        date TEXT,
        start_time TEXT,
        end_time TEXT,
        remind_before INTEGER NOT NULL DEFAULT 0,
        remind_at INTEGER,
        repeat TEXT NOT NULL DEFAULT 'none',
        anchor_date TEXT,
        done INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER,
        reminded_at INTEGER,
        snooze_until INTEGER,
        author TEXT NOT NULL DEFAULT 'pc',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_date ON calendar_items(date);
      CREATE INDEX IF NOT EXISTS idx_calendar_remind ON calendar_items(remind_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_series ON calendar_items(series_id);
      CREATE TABLE IF NOT EXISTS calendar_skips (
        series_id TEXT NOT NULL,
        date TEXT NOT NULL,
        PRIMARY KEY (series_id, date)
      );
    `);
      db.exec("COMMIT;");
      return new MessageStore(db, dbPath);
    } catch (error) {
      try { db.exec("ROLLBACK;"); } catch { /* transaction may not have started or may already be rolled back */ }
      try { db.close(); } catch { /* preserve the original migration error */ }
      throw error;
    }
  }

  /** 完整性自检：返回 "ok" 或 SQLite 给出的原因。 */
  integrityCheck(): string {
    try {
      const rows = this.db.prepare("PRAGMA integrity_check").all() as Row[];
      const first = rows[0];
      return first ? text(first, "integrity_check") || "unknown" : "unknown";
    } catch (error) {
      return "error: " + (error instanceof Error ? error.message : String(error));
    }
  }

  /** 目录里已有的备份，按时间从新到旧。 */
  listBackups(dir: string): { file: string; at: number; bytes: number }[] {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".db"))
        .map((name) => {
          const file = path.join(dir, name);
          const info = statSync(file);
          return { file, at: info.mtimeMs, bytes: info.size };
        })
        .sort((a, b) => b.at - a.at);
    } catch {
      return [];
    }
  }

  /**
   * 备份数据库到 dir，保留最近 keep 份。
   * 刚备份过（默认 6 小时内）就跳过，免得每次启动都写一份。
   */
  backupTo(dir: string, keep = 7, minGapMs = 6 * 3600_000): { file: string; bytes: number } | null {
    try {
      const existing = this.listBackups(dir);
      if (existing[0] && Date.now() - existing[0].at < minGapMs) return null;
      mkdirSync(dir, { recursive: true });
      const now = new Date();
      const stamp =
        now.getFullYear().toString() +
        String(now.getMonth() + 1).padStart(2, "0") +
        String(now.getDate()).padStart(2, "0") +
        "-" +
        String(now.getHours()).padStart(2, "0") +
        String(now.getMinutes()).padStart(2, "0") +
        String(now.getSeconds()).padStart(2, "0") +
        "-" +
        String(now.getMilliseconds()).padStart(3, "0");
      const target = path.join(dir, "whalechat-" + stamp + ".db");
      // VACUUM INTO creates a consistent SQLite snapshot, including committed WAL pages.
      // Copying only the main file after a best-effort checkpoint can silently omit concurrent WAL writes.
      this.db.prepare("VACUUM INTO ?").run(target);
      const bytes = statSync(target).size;
      for (const old of this.listBackups(dir).slice(keep)) rmSync(old.file, { force: true });
      return { file: target, bytes };
    } catch {
      return null;
    }
  }

  /**
   * 完整备份专用：把当前数据库的完整一致快照写到指定文件（不参与自动备份轮转）。
   * VACUUM INTO 生成独立单文件，包含已提交的 WAL 页，恢复时可以整文件替换。
   */
  snapshotTo(file: string): { bytes: number } {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db.prepare("VACUUM INTO ?").run(file);
    return { bytes: statSync(file).size };
  }

  /** 完整备份摘要用的行数统计；表不存在时按 0 处理（老库/测试库）。 */
  dataCounts(): {
    conversations: number;
    messages: number;
    media: number;
    diaries: number;
    calendar: number;
    peers: number;
    moments: number;
    photos: number;
    stickers: number;
    decoCustom: number;
  } {
    const count = (table: string): number => {
      try {
        const row = this.db.prepare("SELECT COUNT(*) AS n FROM " + JSON.stringify(table)).get() as Row | undefined;
        return Number(row?.n ?? 0);
      } catch {
        return 0;
      }
    };
    return {
      conversations: count("conversations"),
      messages: count("messages"),
      media: count("media"),
      diaries: count("diaries"),
      calendar: count("calendar_items"),
      peers: count("peers"),
      moments: count("moments"),
      photos: count("photos"),
      stickers: count("stickers"),
      decoCustom: count("deco_custom"),
    };
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? text(row, "value") : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }
  private appendDeletionEvent(id: string, action: "deleted" | "restored"): number {
    const next = this.deletionLedgerState().currentSequence + 1;
    this.db.prepare(
      "INSERT INTO deletion_events(seq, message_id, action, created_at) VALUES(?, ?, ?, ?)",
    ).run(next, id, action, Date.now());
    this.setMeta("deletion_sequence", String(next));
    return next;
  }

  /** Durable deletion tombstone and ordered event: peers may be offline indefinitely. */
  recordDeletion(id: string): void {
    if (!id) return;
    const deletedAt = Date.now();
    this.transaction(() => {
      if (!this.hasDeletion(id)) {
        this.db.prepare("INSERT OR IGNORE INTO deleted_message_ids(id, deleted_at) VALUES(?, ?)").run(id, deletedAt);
        this.appendDeletionEvent(id, "deleted");
      }
      this.db.prepare("INSERT OR IGNORE INTO deleted_messages(id, deleted_at) VALUES(?, ?)").run(id, deletedAt);
    });
  }

  /** True for both pending tombstones and IDs whose delivery tombstone was already ACKed. */
  hasDeletion(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM deleted_message_ids WHERE id = ?").get(id);
  }

  /** Undoing a deletion appends a restoration event; the sequence itself never rewinds. */
  forgetDeletion(id: string): void {
    this.transaction(() => {
      if (this.hasDeletion(id)) this.appendDeletionEvent(id, "restored");
      this.db.prepare("DELETE FROM deleted_messages WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM deleted_message_ids WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM deletion_acks WHERE message_id = ?").run(id);
    });
  }

  /** Return only tombstones that the specified paired device has not acknowledged yet. */
  deletedMessageIds(deviceId?: string): string[] {
    const rows = deviceId
      ? this.db.prepare(
          "SELECT d.id FROM deleted_messages d WHERE NOT EXISTS " +
            "(SELECT 1 FROM deletion_acks a WHERE a.message_id = d.id AND a.device_id = ?) " +
            "ORDER BY d.deleted_at DESC, d.rowid DESC",
        ).all(deviceId)
      : this.db.prepare("SELECT id FROM deleted_messages ORDER BY deleted_at DESC, rowid DESC").all();
    return rows.map((row) => text(row, "id"));
  }

  /** All historical deleted IDs, including tombstones already ACKed by every currently paired device. */
  allDeletedMessageIds(): string[] {
    const rows = this.db
      .prepare("SELECT id FROM deleted_message_ids ORDER BY deleted_at DESC, rowid DESC")
      .all() as Row[];
    return rows.map((row) => text(row, "id"));
  }

  /** Durable host deletion checkpoint used by the staged generation/fence rollout. */
  deletionLedgerState(): { generation: string; currentSequence: number; compactedThrough: number } {
    const generation = this.getMeta("deletion_generation");
    if (!generation) throw new Error("deletion ledger generation is missing");
    const parse = (key: string): number => {
      const value = Number(this.getMeta(key) ?? "0");
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid deletion ledger value: " + key);
      return value;
    };
    return {
      generation,
      currentSequence: parse("deletion_sequence"),
      compactedThrough: parse("deletion_compacted_through"),
    };
  }

  /**
   * Rotate the host epoch after a detected database rollback. Preserve the permanent
   * ID ledger, rebuild a contiguous snapshot sequence, and invalidate every peer cursor.
   */
  rotateDeletionGenerationForRestore(): { generation: string; currentSequence: number; compactedThrough: number } {
    const generation = randomUUID();
    this.transaction(() => {
      this.db.exec("DELETE FROM deletion_events");
      this.setMeta("deletion_generation", generation);
      this.setMeta("deletion_sequence", "0");
      this.setMeta("deletion_compacted_through", "0");
      this.db.prepare(
        "UPDATE deletion_devices SET generation = ?, acknowledged_seq = 0, delivered_seq = 0",
      ).run(generation);
      const deleted = this.db.prepare(
        "SELECT id, deleted_at FROM deleted_message_ids ORDER BY deleted_at ASC, rowid ASC",
      ).all() as Row[];
      for (const row of deleted) {
        this.appendDeletionEvent(text(row, "id"), "deleted");
      }
    });
    return this.deletionLedgerState();
  }

  deletionEventsAfter(
    sequence: number,
    limit = 500,
  ): { sequence: number; messageId: string; action: "deleted" | "restored"; createdAt: number }[] {
    const rows = this.db.prepare(
      "SELECT seq, message_id, action, created_at FROM deletion_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(Math.max(0, Math.floor(sequence)), safeQueryLimit(limit, 500)) as Row[];
    return rows.map((row) => ({
      sequence: int(row, "seq"),
      messageId: text(row, "message_id"),
      action: text(row, "action") as "deleted" | "restored",
      createdAt: int(row, "created_at"),
    }));
  }

  /** Record the highest event sequence actually sent to a currently paired device. */
  markDeletionEventsDelivered(deviceId: string, generation: string, through: number): boolean {
    return this.transaction(() => {
      const state = this.deletionLedgerState();
      if (!deviceId || generation !== state.generation || !Number.isSafeInteger(through) ||
          through < state.compactedThrough || through > state.currentSequence ||
          !this.findPeer(deviceId)) return false;
      const result = this.db.prepare(
        "UPDATE deletion_devices SET delivered_seq = MAX(delivered_seq, ?) WHERE device_id = ? AND generation = ?",
      ).run(through, deviceId, generation);
      if (Number(result.changes) > 0) return true;
      const existing = this.db.prepare(
        "SELECT delivered_seq FROM deletion_devices WHERE device_id = ? AND generation = ?",
      ).get(deviceId, generation) as Row | undefined;
      return !!existing && int(existing, "delivered_seq") >= through;
    });
  }

  /** Accept only monotonic ACKs bounded by the sequence the host actually delivered. */
  acknowledgeDeletionCursor(deviceId: string, generation: string, through: number): boolean {
    return this.transaction(() => {
      const state = this.deletionLedgerState();
      if (!deviceId || generation !== state.generation || !Number.isSafeInteger(through) ||
          through < state.compactedThrough || through > state.currentSequence) return false;
      const current = this.db.prepare(
        "SELECT acknowledged_seq, delivered_seq FROM deletion_devices WHERE device_id = ? AND generation = ?",
      ).get(deviceId, generation) as Row | undefined;
      if (!current) return false;
      const acknowledged = int(current, "acknowledged_seq");
      const delivered = int(current, "delivered_seq");
      if (through < acknowledged || through > delivered) return false;
      this.db.prepare(
        "UPDATE deletion_devices SET acknowledged_seq = ? WHERE device_id = ? AND generation = ?",
      ).run(through, deviceId, generation);
      // A generation-bound snapshot contains every currently deleted ID through this
      // sequence. Persist the equivalent per-message ACKs as well, so the legacy
      // pending-tombstone query cannot resend IDs already covered by the snapshot.
      this.db.prepare(
        "INSERT OR IGNORE INTO deletion_acks(message_id, device_id) " +
          "SELECT d.id, ? FROM deleted_messages d " +
          "JOIN (SELECT message_id, MAX(seq) AS latest_seq FROM deletion_events GROUP BY message_id) latest " +
          "ON latest.message_id = d.id " +
          "JOIN deletion_events event ON event.message_id = latest.message_id AND event.seq = latest.latest_seq " +
          "WHERE latest.latest_seq <= ? AND event.action = 'deleted'",
      ).run(deviceId, through);
      return true;
    });
  }

  /** A reconnect cursor must match this host generation and cannot exceed its durable ACK. */
  validateDeletionCursor(
    deviceId: string,
    generation: string | null | undefined,
    cursor: number,
  ): { valid: boolean; reason: "ok" | "unknown-device" | "generation-mismatch" | "invalid-cursor" | "below-fence" | "ahead-of-ack" | "stale-cursor" } {
    return this.transaction(() => {
      const state = this.deletionLedgerState();
      if (!this.findPeer(deviceId)) return { valid: false, reason: "unknown-device" };
      if (!generation || generation !== state.generation) return { valid: false, reason: "generation-mismatch" };
      if (!Number.isSafeInteger(cursor) || cursor < 0) return { valid: false, reason: "invalid-cursor" };
      if (cursor < state.compactedThrough) return { valid: false, reason: "below-fence" };
      const row = this.db.prepare(
        "SELECT acknowledged_seq, delivered_seq FROM deletion_devices WHERE device_id = ? AND generation = ?",
      ).get(deviceId, generation) as Row | undefined;
      if (!row || cursor < int(row, "acknowledged_seq")) return { valid: false, reason: "stale-cursor" };
      if (cursor > int(row, "delivered_seq")) return { valid: false, reason: "ahead-of-ack" };
      return { valid: true, reason: "ok" };
    });
  }

  /** Safe checkpoint candidate: the minimum contiguous ACK among every still-authorized device. */
  deletionCompactionCandidate(): number {
    return this.transaction(() => {
      const state = this.deletionLedgerState();
      const peers = this.listPeers();
      if (peers.length === 0) return state.currentSequence;
      const cursors = this.db.prepare(
        "SELECT device_id, acknowledged_seq FROM deletion_devices WHERE generation = ?",
      ).all(state.generation) as Row[];
      const byDevice = new Map(cursors.map((row) => [text(row, "device_id"), int(row, "acknowledged_seq")]));
      return peers.reduce((minimum, peer) => Math.min(minimum, byDevice.get(peer.deviceId) ?? 0), state.currentSequence);
    });
  }

  /** ACKs are scoped to the authenticated socket's device; retain a tombstone until every paired device applies it. */
  acknowledgeDeletions(deviceId: string, ids: string[]): void {
    if (!deviceId || ids.length === 0) return;
    this.transaction(() => {
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO deletion_acks(message_id, device_id) " +
          "SELECT id, ? FROM deleted_messages WHERE id = ?",
      );
      for (const id of new Set(ids)) insert.run(deviceId, id);
      this.db.exec(
        "DELETE FROM deleted_messages WHERE EXISTS (SELECT 1 FROM peers) AND NOT EXISTS (" +
          "SELECT 1 FROM peers p WHERE NOT EXISTS (" +
          "SELECT 1 FROM deletion_acks a WHERE a.message_id = deleted_messages.id AND a.device_id = p.device_id))",
      );
      this.db.exec(
        "DELETE FROM deletion_acks WHERE NOT EXISTS (" +
          "SELECT 1 FROM deleted_messages d WHERE d.id = deletion_acks.message_id)",
      );
    });
  }

  /** 装扮选择（每个 owner 一行：pc 是本机，其余是设备 id）。 */
  getDecoration(ownerId: string): string | null {
    const row = this.db.prepare("SELECT selection FROM decorations WHERE owner_id = ?").get(ownerId) as
      | { selection: string }
      | undefined;
    return row?.selection ?? null;
  }

  setDecoration(ownerId: string, selection: string): void {
    this.db
      .prepare(
        "INSERT INTO decorations (owner_id, selection, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(owner_id) DO UPDATE SET selection = excluded.selection, updated_at = excluded.updated_at",
      )
      .run(ownerId, selection, Date.now());
  }

  /** 所有媒体 id（含所属会话与创建时间），清理孤儿时用。 */
  listMediaIds(): { id: string; size: number }[] {
    return this.db.prepare("SELECT id, size FROM media").all() as { id: string; size: number }[];
  }

  /** 仍被引用的媒体 id：聊天消息、日记、空间相册、会话/用户头像、表情包和自定义装饰。 */
  referencedMediaIds(): Set<string> {
    const ids = new Set<string>();
    const collectMessagePayload = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) collectMessagePayload(item);
        return;
      }
      if (!value || typeof value !== "object") return;
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if ((key === "mediaId" || key === "thumbMediaId") && typeof item === "string" && item) {
          ids.add(item);
        } else {
          collectMessagePayload(item);
        }
      }
    };
    const collectJson = (raw: string, visit: (value: unknown) => void): void => {
      try {
        visit(JSON.parse(raw));
      } catch {
        // Ignore malformed legacy JSON; it cannot safely identify a media reference.
      }
    };

    // Conversation-specific counterpart avatars are stored outside the shared avatars table.
    const conversationAvatars = this.db.prepare("SELECT avatar_media_id FROM conversations").all() as { avatar_media_id: string }[];
    for (const row of conversationAvatars) if (row.avatar_media_id) ids.add(row.avatar_media_id);

    const messages = this.db.prepare("SELECT payload FROM messages").all() as { payload: string }[];
    for (const row of messages) collectJson(row.payload ?? "", collectMessagePayload);

    const diaries = this.db.prepare("SELECT media FROM diaries").all() as { media: string }[];
    for (const row of diaries) collectJson(row.media ?? "[]", collectMessagePayload);

    // moments.images is a JSON array of media IDs rather than objects with mediaId keys.
    const moments = this.db.prepare("SELECT images FROM moments").all() as { images: string }[];
    for (const row of moments) {
      collectJson(row.images ?? "[]", (value) => {
        if (Array.isArray(value)) {
          for (const id of value) if (typeof id === "string" && id) ids.add(id);
        }
      });
    }

    for (const table of ["avatars", "deco_custom", "stickers", "photos"]) {
      const rows = this.db.prepare("SELECT media_id FROM " + table).all() as { media_id: string }[];
      for (const row of rows) if (row.media_id) ids.add(row.media_id);
    }
    return ids;
  }

  deleteMediaRows(ids: string[]): void {
    const statement = this.db.prepare("DELETE FROM media WHERE id = ?");
    for (const id of ids) statement.run(id);
  }

  /** 导入用：这条消息是不是已经有了。 */
  messageExists(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM messages WHERE id = ?").get(id);
  }

  /** 导入用：按原 id / 时间戳插一条。 */
  insertImported(row: {
    id: string;
    chatId: string;
    sender: string;
    ts: number;
    type: string;
    payload: Record<string, unknown>;
  }): void {
    const seqRow = this.db.prepare("SELECT MAX(seq) AS m FROM messages").get() as { m: number | null } | undefined;
    const seq = Number(seqRow?.m ?? 0) + 1;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO messages(id, chat_id, sender, ts, seq, type, payload, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'sent')",
      )
      .run(row.id, row.chatId, row.sender, row.ts, seq, row.type, JSON.stringify(row.payload));
  }

  /** 表情包：按名字调用。 */
  listStickers(): { id: string; name: string; mediaId: string; createdAt: number }[] {
    const rows = this.db
      .prepare("SELECT id, name, media_id, created_at FROM stickers ORDER BY created_at ASC")
      .all() as { id: string; name: string; media_id: string; created_at: number }[];
    return rows.map((row) => ({ id: row.id, name: row.name, mediaId: row.media_id, createdAt: row.created_at }));
  }

  addSticker(row: { id: string; name: string; mediaId: string; createdAt: number }): void {
    this.db
      .prepare("INSERT INTO stickers (id, name, media_id, created_at) VALUES (?, ?, ?, ?)")
      .run(row.id, row.name, row.mediaId, row.createdAt);
  }

  removeSticker(id: string): void {
    this.db.prepare("DELETE FROM stickers WHERE id = ?").run(id);
  }

  /** 日记：按时间倒序取，两个人写的都在里面。 */
  listDiaries(limit = 200): DiaryRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, date, author, text, media, mood, created_at FROM diaries ORDER BY date DESC, created_at DESC LIMIT ?",
      )
      .all(limit) as DiaryRowRaw[];
    return rows.map(diaryRow);
  }

  /** 某一天的所有日记（两个人的都算）。 */
  diariesOfDate(date: string): DiaryRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, date, author, text, media, mood, created_at FROM diaries WHERE date = ? ORDER BY created_at ASC",
      )
      .all(date) as DiaryRowRaw[];
    return rows.map(diaryRow);
  }

  getDiary(id: string): DiaryRow | null {
    const row = this.db
      .prepare("SELECT id, date, author, text, media, mood, created_at FROM diaries WHERE id = ?")
      .get(id) as DiaryRowRaw | undefined;
    return row ? diaryRow(row) : null;
  }

  addDiary(row: {
    id: string;
    date: string;
    author: string;
    text: string;
    media: DiaryMedia[];
    mood?: string;
    createdAt: number;
  }): DiaryRow {
    this.db
      .prepare("INSERT INTO diaries(id, date, author, text, media, mood, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.date, row.author, row.text, JSON.stringify(row.media ?? []), row.mood ?? "", row.createdAt);
    return this.getDiary(row.id) as DiaryRow;
  }

  removeDiary(id: string): boolean {
    const info = this.db.prepare("DELETE FROM diaries WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  /** 某个日期区间的日记（日历页/Android 只读展示用），按日期和时间正序。 */
  diariesBetween(from: string, to: string): DiaryRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, date, author, text, media, mood, created_at FROM diaries " +
          "WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC, id ASC",
      )
      .all(from, to) as DiaryRowRaw[];
    return rows.map(diaryRow);
  }

  // ---------- 日历 / 任务 / 提醒 ----------

  /** 事务包装：要么全成要么全不成（SQLite 同步 API，失败会抛出）。 */
  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const savepoint = "whale_tx_" + depth;
    if (depth === 0) this.db.exec("BEGIN IMMEDIATE");
    else this.db.exec("SAVEPOINT " + savepoint);
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) this.db.exec("COMMIT");
      else this.db.exec("RELEASE SAVEPOINT " + savepoint);
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec("ROLLBACK TO SAVEPOINT " + savepoint);
          this.db.exec("RELEASE SAVEPOINT " + savepoint);
        }
      } catch {
        // 回滚失败就别掩盖原始错误
      }
      throw error;
    } finally {
      this.txDepth = depth;
    }
  }

  /** 区间内（含两端）的日历条目，排序：date ASC、startTime ASC（空最后）、createdAt ASC。 */
  calendarBetween(from: string, to: string): CalendarRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM calendar_items WHERE date IS NOT NULL AND date >= ? AND date <= ? " +
          "ORDER BY date ASC, (start_time IS NULL) ASC, start_time ASC, created_at ASC, id ASC",
      )
      .all(from, to) as Row[];
    return rows.map(calendarRowFromDb);
  }

  /** 无日期任务（含已完成），按创建时间正序。 */
  calendarUndated(): CalendarRow[] {
    const rows = this.db
      .prepare("SELECT * FROM calendar_items WHERE date IS NULL ORDER BY created_at ASC, id ASC")
      .all() as Row[];
    return rows.map(calendarRowFromDb);
  }

  /** 某一天的全部条目（含已完成），按开始时间（空的最后）再按创建时间。 */
  calendarItemsOnDate(date: string): CalendarRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM calendar_items WHERE date = ? " +
          "ORDER BY (start_time IS NULL) ASC, start_time ASC, created_at ASC, id ASC",
      )
      .all(date) as Row[];
    return rows.map(calendarRowFromDb);
  }

  calendarGet(id: string): CalendarRow | null {
    const row = this.db.prepare("SELECT * FROM calendar_items WHERE id = ?").get(id) as Row | undefined;
    return row ? calendarRowFromDb(row) : null;
  }

  calendarInsert(row: CalendarRow): void {
    this.calendarInsertMany([row]);
  }

  /** 批量插入（系列展开可能一次几百上千行），包在事务里。 */
  calendarInsertMany(rows: CalendarRow[]): void {
    if (rows.length === 0) return;
    this.transaction(() => {
      const statement = this.db.prepare(
        "INSERT OR REPLACE INTO calendar_items(id, series_id, kind, title, note, date, start_time, end_time, " +
          "remind_before, remind_at, repeat, anchor_date, done, done_at, reminded_at, snooze_until, author, created_at, updated_at) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        statement.run(
          row.id,
          row.seriesId,
          row.kind,
          row.title,
          row.note,
          row.date,
          row.startTime,
          row.endTime,
          row.remindBefore,
          row.remindAt,
          row.repeat,
          row.anchorDate,
          row.done ? 1 : 0,
          row.doneAt,
          row.remindedAt,
          row.snoozeUntil,
          row.author,
          row.createdAt,
          row.updatedAt,
        );
      }
    });
  }

  /** 按字段局部更新（只更新 patch 里出现且非 undefined 的字段），返回更新后的行。 */
  calendarUpdate(id: string, patch: Partial<Omit<CalendarRow, "id" | "createdAt">>): CalendarRow | null {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const column = CALENDAR_COLUMNS[key];
      if (!column) continue;
      sets.push(column + " = ?");
      if (typeof value === "boolean") values.push(value ? 1 : 0);
      else values.push(value as string | number | null);
    }
    if (sets.length > 0) {
      this.db.prepare("UPDATE calendar_items SET " + sets.join(", ") + " WHERE id = ?").run(...values, id);
    }
    return this.calendarGet(id);
  }

  calendarDelete(id: string): boolean {
    const info = this.db.prepare("DELETE FROM calendar_items WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  /** 同系列的全部行，按日期正序。 */
  calendarSeries(seriesId: string): CalendarRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM calendar_items WHERE series_id = ? " +
          "ORDER BY (date IS NULL) ASC, date ASC, created_at ASC, id ASC",
      )
      .all(seriesId) as Row[];
    return rows.map(calendarRowFromDb);
  }

  /** 库里所有系列 id（扩写 horizon 用）。 */
  calendarSeriesIds(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT series_id FROM calendar_items WHERE series_id IS NOT NULL")
      .all() as { series_id: string }[];
    return rows.map((row) => row.series_id).filter((id) => typeof id === "string" && id.length > 0);
  }

  /** 系列里日期最新的一行（扩写 horizon 的基准）。 */
  calendarLatestInSeries(seriesId: string): CalendarRow | null {
    const row = this.db
      .prepare("SELECT * FROM calendar_items WHERE series_id = ? AND date IS NOT NULL ORDER BY date DESC LIMIT 1")
      .get(seriesId) as Row | undefined;
    return row ? calendarRowFromDb(row) : null;
  }

  /** 删掉系列里 date >= fromDate 的所有行，返回删了几行。 */
  calendarDeleteSeriesFrom(seriesId: string, fromDate: string): number {
    const info = this.db
      .prepare("DELETE FROM calendar_items WHERE series_id = ? AND date IS NOT NULL AND date >= ?")
      .run(seriesId, fromDate);
    return Number(info.changes);
  }

  /** 系列删除后，剩下的历史行脱离系列（保留 repeat 展示，但以后不再扩写）。 */
  calendarDetachSeriesBefore(seriesId: string, beforeDate: string): number {
    const info = this.db
      .prepare("UPDATE calendar_items SET series_id = NULL WHERE series_id = ? AND date IS NOT NULL AND date < ?")
      .run(seriesId, beforeDate);
    return Number(info.changes);
  }

  calendarAddSkip(seriesId: string, date: string): void {
    this.db.prepare("INSERT OR IGNORE INTO calendar_skips(series_id, date) VALUES(?, ?)").run(seriesId, date);
  }

  calendarRemoveSkip(seriesId: string, date: string): void {
    this.db.prepare("DELETE FROM calendar_skips WHERE series_id = ? AND date = ?").run(seriesId, date);
  }

  calendarSkips(seriesId: string): Set<string> {
    const rows = this.db.prepare("SELECT date FROM calendar_skips WHERE series_id = ?").all(seriesId) as {
      date: string;
    }[];
    return new Set(rows.map((row) => row.date));
  }

  /** 到期候选：未完成、到点、且（稍后时间到了 或 还没提醒过）。 */
  calendarDue(now: number): CalendarRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM calendar_items WHERE done = 0 AND remind_at IS NOT NULL AND remind_at <= ? " +
          "AND ((snooze_until IS NOT NULL AND snooze_until <= ?) OR (snooze_until IS NULL AND reminded_at IS NULL)) " +
          "ORDER BY remind_at ASC, created_at ASC, id ASC",
      )
      .all(now, now) as Row[];
    return rows.map(calendarRowFromDb);
  }

  /** 用户上传的自定义装饰（内置条目之外）。 */
  listCustomDeco(): CustomDecoRow[] {
    const rows = this.db
      .prepare("SELECT id, kind, name, media_id, meta, created_at FROM deco_custom ORDER BY created_at ASC")
      .all() as { id: string; kind: string; name: string; media_id: string; meta: string; created_at: number }[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as CustomDecoRow["kind"],
      name: row.name,
      mediaId: row.media_id,
      meta: (JSON.parse(row.meta || "{}") ?? {}) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }

  addCustomDeco(row: CustomDecoRow): void {
    this.db
      .prepare("INSERT INTO deco_custom (id, kind, name, media_id, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.kind, row.name, row.mediaId, JSON.stringify(row.meta ?? {}), row.createdAt);
  }

  removeCustomDeco(id: string): CustomDecoRow | null {
    const found = this.listCustomDeco().find((row) => row.id === id) ?? null;
    if (found) this.db.prepare("DELETE FROM deco_custom WHERE id = ?").run(id);
    return found;
  }

  /** 自定义头像：owner 是 "pc" / "dsh" / 设备 id，值是媒体 id。 */
  getAvatar(ownerId: string): string | null {
    const row = this.db.prepare("SELECT media_id FROM avatars WHERE owner_id = ?").get(ownerId) as
      | { media_id: string }
      | undefined;
    return row?.media_id ?? null;
  }

  listAvatars(): Record<string, string> {
    const rows = this.db.prepare("SELECT owner_id, media_id FROM avatars").all() as {
      owner_id: string;
      media_id: string;
    }[];
    const map: Record<string, string> = {};
    for (const row of rows) map[row.owner_id] = row.media_id;
    return map;
  }

  setAvatar(ownerId: string, mediaId: string): void {
    this.db
      .prepare(
        "INSERT INTO avatars (owner_id, media_id, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(owner_id) DO UPDATE SET media_id = excluded.media_id, updated_at = excluded.updated_at",
      )
      .run(ownerId, mediaId, Date.now());
  }

  clearAvatar(ownerId: string): void {
    this.db.prepare("DELETE FROM avatars WHERE owner_id = ?").run(ownerId);
  }



  maxSeq(): number {
    const row = this.db.prepare("SELECT value FROM app_meta WHERE key = 'message_seq'").get() as Row | undefined;
    const value = row?.["value"];
    return typeof value === "number" ? value : 0;
  }

  /** Allocate and persist a global message sequence number. */
  nextSeq(): number {
    this.db.prepare("UPDATE app_meta SET value = value + 1 WHERE key = 'message_seq'").run();
    return this.maxSeq();
  }

  insert(message: WhaleMessage): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO messages(id, chat_id, sender, ts, seq, type, payload, reply_to, status, reasoning, sender_id, edited_at) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        message.id,
        message.chatId,
        message.sender,
        message.ts,
        message.seq,
        message.payload.type,
        JSON.stringify(messageToJson(message)["payload"]),
        message.replyTo ?? null,
        message.status,
        message.reasoning ?? null,
        message.senderId ?? null,
        message.editedAt ?? null,
      );
    this.db.prepare("UPDATE app_meta SET value = MAX(value, ?) WHERE key = 'message_seq'").run(message.seq);
  }

  /** 编辑一条消息的正文，并推进全局同步序号，让离线设备也能拉到新版本。 */
  updateText(id: string, body: string, seq: number): WhaleMessage | null {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
      if (!row) return null;
    const payload = JSON.parse(text(row, "payload")) as Record<string, unknown>;
    payload.text = body;
    // 改了文字后原来的链接卡片分段就过期了：退回纯文本（编辑不重新抓取），避免显示旧卡片
    delete payload.segments;
    // 旧译文也过期了
    this.db.prepare("DELETE FROM message_translations WHERE message_id = ?").run(id);
    const editedAt = Date.now();
    this.db
      .prepare("UPDATE messages SET payload = ?, edited_at = ?, seq = ? WHERE id = ?")
      .run(JSON.stringify(payload), editedAt, seq, id);
    this.db.prepare("UPDATE app_meta SET value = MAX(value, ?) WHERE key = 'message_seq'").run(seq);
    const current = rowToMessage(row);
    const nextPayload = { ...(current.payload as unknown as Record<string, unknown>) };
    nextPayload.text = body;
    delete nextPayload.segments;
      return { ...current, payload: nextPayload as unknown as typeof current.payload, editedAt, seq };
    });
  }

  recent(limit = 200): WhaleMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages ORDER BY seq DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map(rowToMessage).reverse();
  }

  after(seq: number, limit = 200): WhaleMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(seq, safeQueryLimit(limit, 200)) as Row[];
    return rows.map(rowToMessage);
  }

  /** Incremental API history must query the full database, not the host's 500-message UI cache. */
  afterFiltered(seq: number, options: { from?: string | null; chatId?: string | null; limit?: number } = {}): WhaleMessage[] {
    const clauses = ["seq > ?"];
    const values: (string | number)[] = [seq];
    if (options.from) {
      clauses.push("sender = ?");
      values.push(options.from);
    }
    if (options.chatId) {
      clauses.push("chat_id = ?");
      values.push(options.chatId);
    }
    values.push(safeQueryLimit(options.limit ?? 500, 500));
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`)
      .all(...values) as Row[];
    return rows.map(rowToMessage);
  }

  search(query: string, limit = 100): WhaleMessage[] {
    const like = "%" + query.replace(/[%_\\]/g, (ch) => "\\" + ch) + "%";
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE payload LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?")
      .all(like, limit) as Row[];
    return rows.map(rowToMessage);
  }

  updateStatus(id: string, status: MessageStatus): void {
    this.db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(status, id);
  }

  /** 记一条某台设备的回执，并把聚合状态写回 messages。 */
  recordAck(messageId: string, deviceId: string, status: MessageStatus): MessageStatus {
    this.db
      .prepare("INSERT OR REPLACE INTO message_acks(message_id, device_id, status, at) VALUES(?, ?, ?, ?)")
      .run(messageId, deviceId || "unknown", status, Date.now());
    const rows = this.db
      .prepare("SELECT status FROM message_acks WHERE message_id = ?")
      .all(messageId) as Row[];
    const statuses = rows.map((row) => text(row, "status"));
    const aggregated: MessageStatus = statuses.includes("read")
      ? "read"
      : statuses.includes("delivered")
        ? "delivered"
        : statuses.includes("sent")
          ? "sent"
          : status;
    this.db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(aggregated, messageId);
    return aggregated;
  }

  /** 某条消息在哪些设备上到了什么状态。 */
  acksOf(messageId: string): { deviceId: string; status: string }[] {
    const rows = this.db
      .prepare("SELECT device_id, status FROM message_acks WHERE message_id = ?")
      .all(messageId) as Row[];
    return rows.map((row) => ({ deviceId: text(row, "device_id"), status: text(row, "status") }));
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM message_translations WHERE message_id = ?").run(id);
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  }

  /** Atomically remove a message and persist both its tombstone and ordered deletion event. */
  deleteAndRecordDeletion(id: string): void {
    if (!id) return;
    const deletedAt = Date.now();
    this.transaction(() => {
      this.delete(id);
      if (!this.hasDeletion(id)) {
        this.db.prepare("INSERT OR IGNORE INTO deleted_message_ids(id, deleted_at) VALUES(?, ?)").run(id, deletedAt);
        this.appendDeletionEvent(id, "deleted");
      }
      this.db.prepare("INSERT OR IGNORE INTO deleted_messages(id, deleted_at) VALUES(?, ?)").run(id, deletedAt);
    });
  }

  /** Atomically restore an undone deletion and append its ordered restoration event. */
  restoreDeletedMessage(message: WhaleMessage): void {
    this.transaction(() => {
      if (this.hasDeletion(message.id)) this.appendDeletionEvent(message.id, "restored");
      this.insert(message);
      this.db.prepare("DELETE FROM deleted_messages WHERE id = ?").run(message.id);
      this.db.prepare("DELETE FROM deleted_message_ids WHERE id = ?").run(message.id);
      this.db.prepare("DELETE FROM deletion_acks WHERE message_id = ?").run(message.id);
    });
  }

  messagesOf(chatId: string, limit = 300): WhaleMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq DESC LIMIT ?")
      .all(chatId, limit) as Row[];
    return rows.map(rowToMessage).reverse();
  }

  messageIdsOf(chatId: string): string[] {
    const rows = this.db.prepare("SELECT id FROM messages WHERE chat_id = ? ORDER BY seq ASC").all(chatId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  messageIdAtSeq(sequence: number): string | null {
    const row = this.db.prepare("SELECT id FROM messages WHERE seq = ? ORDER BY rowid DESC LIMIT 1").get(sequence) as { id: string } | undefined;
    return row?.id ?? null;
  }

  messageById(id: string): WhaleMessage | null {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return row ? rowToMessage(row) : null;
  }

  // ---------------- 译文（独立表，不写进消息 payload，避免进入 AI 上下文） ----------------

  saveTranslation(row: TranslationRow): void {
    this.db
      .prepare(
        "INSERT INTO message_translations(message_id, lang, text, source_lang, created_at) VALUES(?, ?, ?, ?, ?) " +
          "ON CONFLICT(message_id, lang) DO UPDATE SET text = excluded.text, source_lang = excluded.source_lang, created_at = excluded.created_at",
      )
      .run(row.messageId, row.lang, row.text, row.sourceLang ?? "", row.createdAt);
  }

  translationFor(messageId: string, lang: string): TranslationRow | null {
    const row = this.db
      .prepare(
        "SELECT t.message_id, t.lang, t.text, t.source_lang, t.created_at, m.chat_id FROM message_translations t " +
          "JOIN messages m ON m.id = t.message_id WHERE t.message_id = ? AND t.lang = ?",
      )
      .get(messageId, lang) as Row | undefined;
    return row ? rowToTranslation(row) : null;
  }

  translationsForChat(chatId: string): TranslationRow[] {
    const rows = this.db
      .prepare(
        "SELECT t.message_id, t.lang, t.text, t.source_lang, t.created_at, m.chat_id FROM message_translations t " +
          "JOIN messages m ON m.id = t.message_id WHERE m.chat_id = ? ORDER BY t.created_at ASC",
      )
      .all(chatId) as Row[];
    return rows.map(rowToTranslation);
  }

  allTranslations(): TranslationRow[] {
    const rows = this.db
      .prepare(
        "SELECT t.message_id, t.lang, t.text, t.source_lang, t.created_at, m.chat_id FROM message_translations t " +
          "JOIN messages m ON m.id = t.message_id ORDER BY t.created_at ASC",
      )
      .all() as Row[];
    return rows.map(rowToTranslation);
  }

  deleteTranslationsForMessage(messageId: string): void {
    this.db.prepare("DELETE FROM message_translations WHERE message_id = ?").run(messageId);
  }

  conversations(): {
    id: string;
    title: string;
    kind: "chat" | "ai" | "group";
    role: string;
    updatedAt: number;
    members: string[];
    behavior?: Record<string, number | undefined>;
    voice?: { mode?: "rvc" | "gpt"; id?: string; coverId?: string };
    persona: string;
    language: string;
    relationship: string;
    avatarMediaId: string;
    autoTranslate: boolean;
  }[] {
    const rows = this.db
      .prepare("SELECT * FROM conversations ORDER BY kind DESC, updated_at DESC")
      .all() as Row[];
    return rows.map((row) => ({
      id: text(row, "id"),
      title: text(row, "title"),
      kind: (["ai", "group"].includes(text(row, "kind")) ? text(row, "kind") : "chat") as "chat" | "ai" | "group",
      role: text(row, "role"),
      updatedAt: int(row, "updated_at"),
      members: parseMembers(text(row, "members")),
      announce: (row as { announce?: string }).announce ?? "",
      persona: text(row, "persona"),
      language: text(row, "language"),
      relationship: text(row, "relationship"),
      avatarMediaId: text(row, "avatar_media_id"),
      autoTranslate: int(row, "auto_translate") !== 0,
      ...(parseBehaviorCell((row as { behavior?: string }).behavior) ?? {}),
      ...(parseVoiceCell((row as { voice?: string }).voice) ?? {}),
    }));
  }

  saveConversation(info: {
    id: string;
    title: string;
    kind: string;
    role: string;
    updatedAt: number;
    members?: string[];
    announce?: string;
    behavior?: Record<string, number | undefined>;
    voice?: { mode?: "rvc" | "gpt"; id?: string; coverId?: string };
    persona?: string;
    language?: string;
    relationship?: string;
    avatarMediaId?: string;
    autoTranslate?: boolean;
  }): void {
    this.db
      .prepare(
        "INSERT INTO conversations(id, title, kind, role, updated_at, members, announce, behavior, voice, persona, language, relationship, avatar_media_id, auto_translate) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET title = excluded.title, role = excluded.role, updated_at = excluded.updated_at, members = excluded.members, announce = excluded.announce, behavior = excluded.behavior, voice = excluded.voice, persona = excluded.persona, language = excluded.language, relationship = excluded.relationship, avatar_media_id = excluded.avatar_media_id, auto_translate = excluded.auto_translate",
      )
      .run(
        info.id,
        info.title,
        info.kind,
        info.role,
        info.updatedAt,
        JSON.stringify(info.members ?? []),
        info.announce ?? "",
        JSON.stringify(info.behavior ?? {}),
        JSON.stringify(info.voice ?? {}),
        info.persona ?? "",
        info.language ?? "",
        info.relationship ?? "",
        info.avatarMediaId ?? "",
        info.autoTranslate === false ? 0 : 1,
      );
  }

  touchConversation(id: string, updatedAt: number): void {
    this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(updatedAt, id);
  }

  /** Delete an AI conversation and persist every message tombstone in one transaction. */
  deleteConversationAndRecordDeletions(id: string): string[] {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT id FROM messages WHERE chat_id = ? ORDER BY seq ASC").all(id) as { id: string }[];
      const messageIds = rows.map((row) => row.id);
      const deletedAt = Date.now();
      for (const messageId of messageIds) {
        this.db.prepare("DELETE FROM message_translations WHERE message_id = ?").run(messageId);
        this.db.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
        if (!this.hasDeletion(messageId)) {
          this.db.prepare("INSERT OR IGNORE INTO deleted_message_ids(id, deleted_at) VALUES(?, ?)").run(messageId, deletedAt);
          this.appendDeletionEvent(messageId, "deleted");
        }
        this.db.prepare("INSERT OR IGNORE INTO deleted_messages(id, deleted_at) VALUES(?, ?)").run(messageId, deletedAt);
      }
      this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
      return messageIds;
    });
  }

  deleteConversation(id: string): void {
    this.db
      .prepare("DELETE FROM message_translations WHERE message_id IN (SELECT id FROM messages WHERE chat_id = ?)")
      .run(id);
    this.db.prepare("DELETE FROM messages WHERE chat_id = ?").run(id);
    this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  /** 群聊功能已经删掉了：老库里残留的群会话连同消息一起清掉，返回清掉的会话 id。 */
  purgeGroupConversations(): string[] {
    const rows = this.db.prepare("SELECT id FROM conversations WHERE kind = 'group'").all() as { id: string }[];
    const ids = rows.map((row) => row.id).filter((id) => id !== "chat");
    for (const id of ids) this.deleteConversation(id);
    return ids;
  }

  getPeer(): Peer | null {
    const row = this.db
      .prepare("SELECT * FROM peers ORDER BY paired_at DESC LIMIT 1")
      .get() as Row | undefined;
    if (!row) return null;
    return {
      deviceId: text(row, "device_id"),
      name: text(row, "name"),
      publicKeyBase64: text(row, "public_key"),
      pairedAt: int(row, "paired_at"),
    };
  }

  /** 保存（或更新）一台设备，不再清掉其他设备；新设备 epoch 从当前 generation 的 0 游标开始。 */
  savePeer(peer: Peer): void {
    this.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO peers(device_id, name, public_key, paired_at) VALUES(?, ?, ?, ?)")
        .run(peer.deviceId, peer.name, peer.publicKeyBase64, peer.pairedAt);
      const generation = this.deletionLedgerState().generation;
      this.db.prepare(
        "INSERT OR IGNORE INTO deletion_devices(device_id, generation, acknowledged_seq, delivered_seq) VALUES(?, ?, 0, 0)",
      ).run(peer.deviceId, generation);
    });
  }

  /**
   * Atomically consume a fresh reconnect nonce. The nonce history is persisted
   * across host restarts so a captured valid hello cannot be replayed later.
   * Entries older than one year are pruned to keep the table bounded.
   */
  consumeDeviceHelloNonce(deviceId: string, nonceHash: string, now = Date.now()): boolean {
    if (!deviceId || !nonceHash) return false;
    return this.transaction(() => {
      this.db.prepare("DELETE FROM device_hello_nonces WHERE created_at < ?")
        .run(now - 365 * 24 * 60 * 60 * 1000);
      const result = this.db.prepare(
        "INSERT OR IGNORE INTO device_hello_nonces(device_id, nonce_hash, created_at) VALUES(?, ?, ?)",
      ).run(deviceId, nonceHash, now);
      return result.changes === 1;
    });
  }

  /** 所有已配对设备（最新在前）。 */
  listPeers(): Peer[] {
    const rows = this.db
      .prepare("SELECT * FROM peers ORDER BY paired_at DESC")
      .all() as Row[];
    return rows.map((row) => ({
      deviceId: text(row, "device_id"),
      name: text(row, "name"),
      publicKeyBase64: text(row, "public_key"),
      pairedAt: int(row, "paired_at"),
    }));
  }

  findPeer(deviceId: string): Peer | null {
    const row = this.db
      .prepare("SELECT * FROM peers WHERE device_id = ? LIMIT 1")
      .get(deviceId) as Row | undefined;
    if (!row) return null;
    return {
      deviceId: text(row, "device_id"),
      name: text(row, "name"),
      publicKeyBase64: text(row, "public_key"),
      pairedAt: int(row, "paired_at"),
    };
  }

  removePeer(deviceId: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM peers WHERE device_id = ?").run(deviceId);
      this.db.prepare("DELETE FROM deletion_devices WHERE device_id = ?").run(deviceId);
      this.db.prepare("DELETE FROM device_hello_nonces WHERE device_id = ?").run(deviceId);
    });
  }

  clearPeer(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM peers");
      this.db.exec("DELETE FROM deletion_devices");
      this.db.exec("DELETE FROM device_hello_nonces");
    });
  }

  saveMedia(record: MediaRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO media(id, name, mime, size) VALUES(?, ?, ?, ?)")
      .run(record.id, record.name, record.mime, record.size);
  }

  // ---------- 空间 ----------

  listMoments(limit = 50): SpaceMoment[] {
    const rows = this.db
      .prepare("SELECT * FROM moments ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => this.momentFromRow(row));
  }

  private momentFromRow(row: Row): SpaceMoment {
    const id = text(row, "id");
    const likes = this.db
      .prepare("SELECT author FROM moment_likes WHERE moment_id = ?")
      .all(id) as Row[];
    const comments = this.db
      .prepare("SELECT * FROM moment_comments WHERE moment_id = ? ORDER BY created_at ASC")
      .all(id) as Row[];
    return {
      id,
      author: text(row, "author"),
      text: text(row, "text"),
      images: JSON.parse(text(row, "images") || "[]") as string[],
      createdAt: int(row, "created_at"),
      likes: likes.map((item) => text(item, "author")),
      comments: comments.map((item) => ({
        id: text(item, "id"),
        author: text(item, "author"),
        text: text(item, "text"),
        createdAt: int(item, "created_at"),
      })),
    };
  }

  addMoment(input: { author: string; text: string; images?: string[] }): SpaceMoment {
    const id = "m_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1e4).toString(36);
    this.db
      .prepare("INSERT INTO moments(id, author, text, images, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(id, input.author, input.text, JSON.stringify(input.images ?? []), Date.now());
    return this.momentFromRow(this.db.prepare("SELECT * FROM moments WHERE id = ?").get(id) as Row);
  }

  deleteMoment(id: string): void {
    this.db.prepare("DELETE FROM moments WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM moment_likes WHERE moment_id = ?").run(id);
    this.db.prepare("DELETE FROM moment_comments WHERE moment_id = ?").run(id);
  }

  toggleLike(momentId: string, author: string): { liked: boolean } {
    const existing = this.db
      .prepare("SELECT 1 FROM moment_likes WHERE moment_id = ? AND author = ?")
      .get(momentId, author);
    if (existing) {
      this.db.prepare("DELETE FROM moment_likes WHERE moment_id = ? AND author = ?").run(momentId, author);
      return { liked: false };
    }
    this.db.prepare("INSERT INTO moment_likes(moment_id, author) VALUES(?, ?)").run(momentId, author);
    return { liked: true };
  }

  /** 记一次空间访问。 */
  recordVisit(visitor: string): void {
    this.db
      .prepare("INSERT INTO space_visits(id, visitor, created_at) VALUES(?, ?, ?)")
      .run("v_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36), visitor, Date.now());
  }

  /** 最近访客：按人取最近一次，最多 limit 个。 */
  listVisits(limit = 8): { visitor: string; at: number }[] {
    const rows = this.db
      .prepare("SELECT visitor, MAX(created_at) AS at FROM space_visits GROUP BY visitor ORDER BY at DESC LIMIT ?")
      .all(limit) as { visitor: string; at: number }[];
    return rows.map((row) => ({ visitor: row.visitor, at: row.at }));
  }

  /** 删一条评论（只能删自己发的，由调用方判断）。 */
  deleteComment(commentId: string): boolean {
    const result = this.db.prepare("DELETE FROM moment_comments WHERE id = ?").run(commentId);
    return Number(result.changes) > 0;
  }

  /** 按 id 取一条评论，用来校验作者。 */
  findComment(commentId: string): { id: string; momentId: string; author: string } | null {
    const row = this.db
      .prepare("SELECT id, moment_id, author FROM moment_comments WHERE id = ?")
      .get(commentId) as { id: string; moment_id: string; author: string } | undefined;
    return row ? { id: row.id, momentId: row.moment_id, author: row.author } : null;
  }

  addComment(momentId: string, author: string, text: string): SpaceComment {
    const id = "c_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1e4).toString(36);
    const createdAt = Date.now();
    this.db
      .prepare("INSERT INTO moment_comments(id, moment_id, author, text, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(id, momentId, author, text, createdAt);
    return { id, author, text, createdAt };
  }

  listPhotos(album = ""): SpacePhoto[] {
    const rows = album
      ? (this.db.prepare("SELECT * FROM photos WHERE album = ? ORDER BY created_at DESC").all(album) as Row[])
      : (this.db.prepare("SELECT * FROM photos ORDER BY created_at DESC").all() as Row[]);
    return rows.map((row) => ({
      id: text(row, "id"),
      mediaId: text(row, "media_id"),
      caption: text(row, "caption"),
      album: text(row, "album"),
      createdAt: int(row, "created_at"),
    }));
  }

  addPhoto(input: { mediaId: string; caption?: string; album?: string }): SpacePhoto {
    const id = "p_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1e4).toString(36);
    const createdAt = Date.now();
    this.db
      .prepare("INSERT INTO photos(id, media_id, caption, album, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(id, input.mediaId, input.caption ?? "", input.album ?? "默认", createdAt);
    return { id, mediaId: input.mediaId, caption: input.caption ?? "", album: input.album ?? "默认", createdAt };
  }

  deletePhoto(id: string): void {
    this.db.prepare("DELETE FROM photos WHERE id = ?").run(id);
  }

  listGuestbook(limit = 100): SpaceNote[] {
    const rows = this.db
      .prepare("SELECT * FROM guestbook ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => {
      const replyTo = text(row, "reply_to");
      return {
        id: text(row, "id"),
        author: text(row, "author"),
        text: text(row, "text"),
        createdAt: int(row, "created_at"),
        ...(replyTo ? { replyTo } : {}),
      };
    });
  }

  addGuestbookNote(author: string, text: string, replyTo?: string): SpaceNote {
    const id = "g_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1e4).toString(36);
    const createdAt = Date.now();
    this.db
      .prepare("INSERT INTO guestbook(id, author, text, created_at, reply_to) VALUES(?, ?, ?, ?, ?)")
      .run(id, author, text, createdAt, replyTo ?? null);
    return { id, author, text, createdAt, ...(replyTo ? { replyTo } : {}) };
  }

  deleteGuestbookNote(id: string): void {
    this.db.prepare("DELETE FROM guestbook WHERE id = ?").run(id);
  }

  getMedia(id: string): MediaRecord | null {
    const row = this.db.prepare("SELECT * FROM media WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: text(row, "id"),
      name: text(row, "name"),
      mime: text(row, "mime"),
      size: int(row, "size"),
    };
  }
}

function rowToMessage(row: Row): WhaleMessage {
  const json = {
    id: text(row, "id"),
    chatId: text(row, "chat_id"),
    sender: text(row, "sender"),
    ts: int(row, "ts"),
    seq: int(row, "seq"),
    replyTo: nullableText(row, "reply_to"),
    status: text(row, "status") || "sent",
    reasoning: nullableText(row, "reasoning"),
    senderId: nullableText(row, "sender_id") ?? undefined,
    editedAt: nullableInt(row, "edited_at"),
    type: text(row, "type"),
    payload: JSON.parse(text(row, "payload")) as Record<string, unknown>,
  };
  return messageFromJson(json);
}

function rowToTranslation(row: Row): TranslationRow {
  return {
    messageId: text(row, "message_id"),
    chatId: text(row, "chat_id"),
    lang: text(row, "lang"),
    text: text(row, "text"),
    sourceLang: text(row, "source_lang"),
    createdAt: int(row, "created_at"),
  };
}

export function messageStatus(value: unknown): MessageStatus {
  return toMessageStatus(value);
}


/** Keep caller-controlled SQL limits finite and positive. */
function safeQueryLimit(value: number, fallback: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(value, 2_000);
}
