package com.whalechat.whalechat.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.whalechat.whalechat.protocol.ChatMessage
import com.whalechat.whalechat.protocol.ConversationInfo
import com.whalechat.whalechat.protocol.Wire
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

// A process-wide writer gate covers every MessageStore instance and SQLite connection.
private val MESSAGE_STORE_WRITE_LOCK = Any()

/** 本地删除同步检查点。 */
data class DeletionCheckpoint(val generation: String?, val sequence: Long)

/** 手机本地 SQLite：聊过的消息和会话列表，断网也能看。 */
class MessageStore(context: Context) : SQLiteOpenHelper(context, "whalechat.db", null, 5) {
    init {
        // WAL keeps committed message/cursor transactions durable across process restarts.
        setWriteAheadLoggingEnabled(true)
    }

    // SQLite permits concurrent readers but only one writer. Serialize writes made through
    // this helper so callers cannot contend for the same pooled connection indefinitely.
    private inline fun <T> withWriteLock(block: () -> T): T = synchronized(MESSAGE_STORE_WRITE_LOCK, block)

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                chat_id TEXT NOT NULL,
                sender TEXT NOT NULL,
                ts INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                type TEXT NOT NULL,
                payload TEXT NOT NULL,
                status TEXT NOT NULL,
                reasoning TEXT,
                reply_to TEXT,
                sender_id TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq)")
        db.execSQL("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS deletion_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.execSQL(
            "INSERT OR IGNORE INTO app_meta(key, value) VALUES('message_seq', COALESCE((SELECT MAX(seq) FROM messages), 0))",
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                kind TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0,
                persona TEXT NOT NULL DEFAULT '',
                language TEXT NOT NULL DEFAULT '',
                relationship TEXT NOT NULL DEFAULT '',
                avatar_media_id TEXT NOT NULL DEFAULT '',
                auto_translate INTEGER NOT NULL DEFAULT 1
            )
            """.trimIndent(),
        )
    }

    private fun addColumnIfMissing(db: SQLiteDatabase, table: String, column: String, declaration: String) {
        val exists = db.rawQuery("PRAGMA table_info($table)", null).use { cursor ->
            val nameIndex = cursor.getColumnIndexOrThrow("name")
            var found = false
            while (cursor.moveToNext()) {
                if (cursor.getString(nameIndex) == column) {
                    found = true
                    break
                }
            }
            found
        }
        if (!exists) db.execSQL("ALTER TABLE $table ADD COLUMN $column $declaration")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // v1 → v2：消息加 sender_id（装扮要按发送者归因）
        if (oldVersion < 2) addColumnIfMissing(db, "messages", "sender_id", "TEXT")
        // SQLiteOpenHelper wraps onUpgrade in a transaction. Do not swallow ALTER errors:
        // a partial migration must fail and roll back rather than masquerade as success.
        if (oldVersion < 3) {
            addColumnIfMissing(db, "conversations", "persona", "TEXT NOT NULL DEFAULT ''")
            addColumnIfMissing(db, "conversations", "language", "TEXT NOT NULL DEFAULT ''")
            addColumnIfMissing(db, "conversations", "relationship", "TEXT NOT NULL DEFAULT ''")
            addColumnIfMissing(db, "conversations", "avatar_media_id", "TEXT NOT NULL DEFAULT ''")
            addColumnIfMissing(db, "conversations", "auto_translate", "INTEGER NOT NULL DEFAULT 1")
        }
        if (oldVersion < 4) {
            db.execSQL("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
            db.execSQL(
                "INSERT OR IGNORE INTO app_meta(key, value) VALUES('message_seq', COALESCE((SELECT MAX(seq) FROM messages), 0))",
            )
        }
        if (oldVersion < 5) {
            db.execSQL("CREATE TABLE IF NOT EXISTS deletion_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        }
    }

    fun upsert(message: ChatMessage) = withWriteLock {
        val values = ContentValues().apply {
            put("id", message.id)
            put("chat_id", message.chatId)
            put("sender", message.sender)
            put("ts", message.ts)
            put("seq", message.seq)
            put("type", message.type)
            put("payload", message.payload.toString())
            put("status", message.status)
            put("reasoning", message.reasoning)
            put("reply_to", message.replyTo)
            put("sender_id", message.senderId)
        }
        val db = writableDatabase
        db.beginTransaction()
        try {
            val rowId = db.insertWithOnConflict("messages", null, values, SQLiteDatabase.CONFLICT_REPLACE)
            check(rowId != -1L) { "无法保存本地消息" }
            // Keep a high-water mark outside the message rows; deleting the newest row must not rewind sync.
            db.execSQL("UPDATE app_meta SET value = MAX(value, ?) WHERE key = 'message_seq'", arrayOf(message.seq))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun updateStatus(id: String, status: String) = withWriteLock {
        val values = ContentValues().apply { put("status", status) }
        writableDatabase.update("messages", values, "id = ?", arrayOf(id))
    }

    /** A process can die after persisting an outgoing message but before its ACK arrives. */
    fun recoverPendingOutgoing(): Int = withWriteLock {
        val values = ContentValues().apply { put("status", "failed") }
        writableDatabase.update(
            "messages", values,
            "sender = ? AND status = ?",
            arrayOf("mobile", "sending"),
        )
    }

    fun delete(id: String) {
        deleteMany(listOf(id))
    }

    /**
     * Apply a server deletion batch atomically. The sync high-water mark is deliberately
     * retained so a restart cannot request history from before messages already observed.
     */
    fun deleteMany(ids: Collection<String>): Int = applyDeletionBatch(ids)

    /**
     * Atomically apply a deletion page and, on the final page, persist its host
     * generation/cursor in the same SQLite transaction. A crash before the last
     * page leaves the old cursor so the host safely replays the full snapshot.
     */
    fun applyDeletionBatch(
        ids: Collection<String>,
        checkpointGeneration: String? = null,
        checkpointSequence: Long? = null,
    ): Int = withWriteLock {
        require((checkpointGeneration == null) == (checkpointSequence == null)) {
            "deletion checkpoint generation and sequence must be supplied together"
        }
        require(checkpointSequence == null || checkpointSequence >= 0L) {
            "deletion checkpoint sequence must not be negative"
        }
        val uniqueIds = ids.asSequence().filter { it.isNotBlank() }.distinct().toList()
        if (uniqueIds.isEmpty() && checkpointGeneration == null) return 0
        val db = writableDatabase
        db.beginTransaction()
        try {
            var removed = 0
            if (uniqueIds.isNotEmpty()) {
                val statement = db.compileStatement("DELETE FROM messages WHERE id = ?")
                try {
                    removed = uniqueIds.sumOf { id ->
                        statement.bindString(1, id)
                        statement.executeUpdateDelete().also { statement.clearBindings() }
                    }
                } finally {
                    statement.close()
                }
            }
            if (checkpointGeneration != null && checkpointSequence != null) {
                val generation = ContentValues().apply {
                    put("key", "generation")
                    put("value", checkpointGeneration)
                }
                val sequence = ContentValues().apply {
                    put("key", "sequence")
                    put("value", checkpointSequence.toString())
                }
                db.insertWithOnConflict("deletion_meta", null, generation, SQLiteDatabase.CONFLICT_REPLACE)
                db.insertWithOnConflict("deletion_meta", null, sequence, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
            return removed
        } finally {
            db.endTransaction()
        }
    }

    /** Durable marker: keep requesting an authoritative history reset until the host ACKs it. */
    fun fullSyncPending(): Boolean {
        readableDatabase.rawQuery(
            "SELECT value FROM deletion_meta WHERE key = 'full_sync_pending'",
            null,
        ).use { cursor ->
            return cursor.moveToFirst() && cursor.getString(0) == "1"
        }
    }

    fun setFullSyncPending(pending: Boolean) = withWriteLock {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val value = ContentValues().apply {
                put("key", "full_sync_pending")
                put("value", if (pending) "1" else "0")
            }
            db.insertWithOnConflict("deletion_meta", null, value, SQLiteDatabase.CONFLICT_REPLACE)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /** Read the last deletion snapshot only after its local SQLite commit. */
    fun deletionCheckpoint(): DeletionCheckpoint {
        var generation: String? = null
        var sequence = 0L
        readableDatabase.rawQuery("SELECT key, value FROM deletion_meta", null).use { cursor ->
            while (cursor.moveToNext()) {
                when (cursor.getString(0)) {
                    "generation" -> generation = cursor.getString(1)
                    "sequence" -> sequence = cursor.getString(1).toLongOrNull() ?: 0L
                }
            }
        }
        return DeletionCheckpoint(generation, sequence)
    }

    /** Reset local messages only when the host explicitly requires an authoritative full-history sync. */
    fun clearMessagesForFullSync() = withWriteLock {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.delete("messages", null, null)
            db.execSQL("UPDATE app_meta SET value = 0 WHERE key = 'message_seq'")
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun recent(limit: Int = 500): List<ChatMessage> = query(
        "SELECT * FROM messages ORDER BY seq DESC LIMIT ${safeLimit(limit)}",
    ).reversed()

    /** Message identity at a sync cursor; retained rows let the host detect DB rollback. */
    fun messageIdAtSeq(sequence: Long): String? {
        if (sequence <= 0L) return null
        readableDatabase.rawQuery(
            "SELECT id FROM messages WHERE seq = ? ORDER BY rowid DESC LIMIT 1",
            arrayOf(sequence.toString()),
        ).use { cursor ->
            if (cursor.moveToFirst()) return cursor.getString(0)
        }
        return null
    }

    fun messagesOf(chatId: String, limit: Int = 500): List<ChatMessage> = query(
        "SELECT * FROM messages WHERE chat_id = ? ORDER BY seq ASC LIMIT ${safeLimit(limit)}",
        arrayOf(chatId),
    )

    fun search(query: String, limit: Int = 100): List<ChatMessage> {
        val like = "%" + query.replace("%", "\\%").replace("_", "\\_") + "%"
        return query("SELECT * FROM messages WHERE payload LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ${safeLimit(limit, 100)}", arrayOf(like))
    }

    /** Bound caller-controlled limits so negative values cannot disable SQLite's LIMIT. */
    private fun safeLimit(limit: Int, default: Int = 500): Int =
        if (limit <= 0) default else limit.coerceAtMost(2_000)

    fun maxSeq(): Long {
        readableDatabase.rawQuery(
            "SELECT MAX((SELECT value FROM app_meta WHERE key = 'message_seq'), COALESCE((SELECT MAX(seq) FROM messages), 0))",
            null,
        ).use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) return cursor.getLong(0)
        }
        return 0L
    }

    /** Advance the durable sync high-water mark to the host's welcome cursor after the final page. */
    fun advanceMessageCursor(sequence: Long) = withWriteLock {
        require(sequence >= 0L) { "message cursor must not be negative" }
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.execSQL("INSERT OR IGNORE INTO app_meta(key, value) VALUES('message_seq', 0)")
            db.execSQL(
                "UPDATE app_meta SET value = MAX(value, ?) WHERE key = 'message_seq'",
                arrayOf(sequence),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    private fun query(sql: String, args: Array<String>? = null): List<ChatMessage> {
        val list = mutableListOf<ChatMessage>()
        readableDatabase.rawQuery(sql, args).use { cursor ->
            while (cursor.moveToNext()) {
                try {
                    list.add(rowToMessage(cursor))
                } catch (error: Exception) {
                    // 坏行跳过
                }
            }
        }
        return list
    }

    private fun rowToMessage(cursor: android.database.Cursor): ChatMessage {
        val payload = Wire.json.parseToJsonElement(cursor.getString(cursor.getColumnIndexOrThrow("payload")))
        return ChatMessage(
            id = cursor.getString(cursor.getColumnIndexOrThrow("id")),
            chatId = cursor.getString(cursor.getColumnIndexOrThrow("chat_id")),
            sender = cursor.getString(cursor.getColumnIndexOrThrow("sender")),
            ts = cursor.getLong(cursor.getColumnIndexOrThrow("ts")),
            seq = cursor.getLong(cursor.getColumnIndexOrThrow("seq")),
            type = cursor.getString(cursor.getColumnIndexOrThrow("type")),
            payload = payload.jsonObject as JsonObject,
            status = cursor.getString(cursor.getColumnIndexOrThrow("status")),
            reasoning = cursor.getStringOrNull("reasoning"),
            replyTo = cursor.getStringOrNull("reply_to"),
            senderId = cursor.getStringOrNull("sender_id"),
        )
    }

    private fun android.database.Cursor.getStringOrNull(column: String): String? {
        val index = getColumnIndex(column)
        return if (index < 0 || isNull(index)) null else getString(index)
    }

    private fun android.database.Cursor.getIntOrNull(column: String): Int? {
        val index = getColumnIndex(column)
        return if (index < 0 || isNull(index)) null else getInt(index)
    }

    fun conversations(): List<ConversationInfo> {
        val list = mutableListOf<ConversationInfo>()
        readableDatabase.rawQuery("SELECT * FROM conversations ORDER BY updated_at DESC", null).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(
                    ConversationInfo(
                        id = cursor.getString(cursor.getColumnIndexOrThrow("id")),
                        title = cursor.getString(cursor.getColumnIndexOrThrow("title")),
                        kind = cursor.getString(cursor.getColumnIndexOrThrow("kind")),
                        role = cursor.getStringOrNull("role") ?: "",
                        updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
                        persona = cursor.getStringOrNull("persona") ?: "",
                        language = cursor.getStringOrNull("language") ?: "",
                        relationship = cursor.getStringOrNull("relationship") ?: "",
                        avatarMediaId = cursor.getStringOrNull("avatar_media_id") ?: "",
                        autoTranslate = cursor.getIntOrNull("auto_translate")?.let { it != 0 } ?: true,
                    ),
                )
            }
        }
        return list
    }

    fun saveConversation(info: ConversationInfo) = withWriteLock {
        val values = ContentValues().apply {
            put("id", info.id)
            put("title", info.title)
            put("kind", info.kind)
            put("role", info.role)
            put("updated_at", info.updatedAt)
            put("persona", info.persona)
            put("language", info.language)
            put("relationship", info.relationship)
            put("avatar_media_id", info.avatarMediaId)
            put("auto_translate", if (info.autoTranslate) 1 else 0)
        }
        writableDatabase.insertWithOnConflict("conversations", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun clearConversations() = withWriteLock {
        writableDatabase.delete("conversations", null, null)
    }
}
