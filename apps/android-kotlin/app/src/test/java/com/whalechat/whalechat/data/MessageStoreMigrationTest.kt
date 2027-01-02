package com.whalechat.whalechat.data

import android.app.Application
import android.database.sqlite.SQLiteDatabase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MessageStoreMigrationTest {
    private val context: Application = RuntimeEnvironment.getApplication()

    @Test
    fun upgradesVersionOneDatabaseToCurrentSchemaWithoutLosingMessages() {
        context.deleteDatabase("whalechat.db")
        val file = context.getDatabasePath("whalechat.db")
        file.parentFile?.mkdirs()
        SQLiteDatabase.openOrCreateDatabase(file, null).use { legacy ->
            legacy.execSQL(
                """CREATE TABLE messages (
                    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender TEXT NOT NULL,
                    ts INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
                    payload TEXT NOT NULL, status TEXT NOT NULL, reasoning TEXT, reply_to TEXT
                )""".trimIndent(),
            )
            legacy.execSQL(
                """INSERT INTO messages(id, chat_id, sender, ts, seq, type, payload, status)
                   VALUES('legacy-message', 'legacy-chat', 'host', 1000, 42, 'text', '{"text":"keep"}', 'delivered')""",
            )
            legacy.execSQL(
                """CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0
                )""".trimIndent(),
            )
            legacy.execSQL(
                """INSERT INTO conversations(id, title, kind) VALUES('legacy-chat', 'Legacy', 'chat')""",
            )
            legacy.version = 1
        }

        val upgraded = MessageStore(context)
        try {
            val message = upgraded.recent(10).single()
            assertEquals("legacy-message", message.id)
            assertEquals(42L, message.seq)
            assertEquals("delivered", message.status)
            assertEquals(42L, upgraded.maxSeq())

            val messageColumns = columns(upgraded.readableDatabase, "messages")
            assertTrue("v1 -> v2 sender_id column missing", "sender_id" in messageColumns)
            val conversationColumns = columns(upgraded.readableDatabase, "conversations")
            assertTrue("persona migration missing", "persona" in conversationColumns)
            assertTrue("language migration missing", "language" in conversationColumns)
            assertTrue("relationship migration missing", "relationship" in conversationColumns)
            assertTrue("avatar_media_id migration missing", "avatar_media_id" in conversationColumns)
            assertTrue("auto_translate migration missing", "auto_translate" in conversationColumns)
            assertTrue("deletion metadata table missing", tableExists(upgraded.readableDatabase, "deletion_meta"))
            assertEquals(5, upgraded.readableDatabase.version)
        } finally {
            upgraded.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun versionFourUpgradeAddsDeletionMetadataWithoutResettingSyncCursor() {
        context.deleteDatabase("whalechat.db")
        val file = context.getDatabasePath("whalechat.db")
        file.parentFile?.mkdirs()
        SQLiteDatabase.openOrCreateDatabase(file, null).use { legacy ->
            legacy.execSQL(
                """CREATE TABLE messages (
                    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender TEXT NOT NULL,
                    ts INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
                    payload TEXT NOT NULL, status TEXT NOT NULL, reasoning TEXT, reply_to TEXT,
                    sender_id TEXT
                )""".trimIndent(),
            )
            legacy.execSQL(
                """CREATE TABLE app_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)""",
            )
            legacy.execSQL("INSERT INTO app_meta(key, value) VALUES('message_seq', 900)")
            legacy.execSQL(
                """CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0,
                    persona TEXT NOT NULL DEFAULT '', language TEXT NOT NULL DEFAULT '',
                    relationship TEXT NOT NULL DEFAULT '', avatar_media_id TEXT NOT NULL DEFAULT '',
                    auto_translate INTEGER NOT NULL DEFAULT 1
                )""".trimIndent(),
            )
            legacy.version = 4
        }

        val upgraded = MessageStore(context)
        try {
            assertEquals(900L, upgraded.maxSeq())
            assertTrue(tableExists(upgraded.readableDatabase, "deletion_meta"))
            assertEquals(5, upgraded.readableDatabase.version)
        } finally {
            upgraded.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    private fun columns(db: SQLiteDatabase, table: String): Set<String> =
        db.rawQuery("PRAGMA table_info($table)", null).use { cursor ->
            val name = cursor.getColumnIndexOrThrow("name")
            buildSet { while (cursor.moveToNext()) add(cursor.getString(name)) }
        }

    private fun tableExists(db: SQLiteDatabase, table: String): Boolean =
        db.rawQuery(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            arrayOf(table),
        ).use { it.moveToFirst() }
}
