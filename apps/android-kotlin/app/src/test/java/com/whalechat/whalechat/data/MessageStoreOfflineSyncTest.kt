package com.whalechat.whalechat.data

import android.app.Application
import com.whalechat.whalechat.protocol.ChatMessage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MessageStoreOfflineSyncTest {
    private val context: Application = RuntimeEnvironment.getApplication()

    @Before
    fun clearDatabase() {
        context.deleteDatabase("whalechat.db")
    }

    @After
    fun closeDatabase() {
        context.deleteDatabase("whalechat.db")
    }

    private fun message(id: String, seq: Long) = ChatMessage(
        id = id,
        chatId = "chat",
        sender = "host",
        ts = seq * 1000,
        seq = seq,
        type = "text",
        payload = buildJsonObject { put("text", JsonPrimitive("offline-$id")) },
    )

    @Test
    fun offlineDeletionBatchSurvivesDatabaseReopenWithoutRewindingSyncCursor() {
        val first = MessageStore(context)
        (1L..24L).forEach { seq -> first.upsert(message("offline-$seq", seq)) }
        assertEquals(24L, first.maxSeq())

        // Simulate the server sending a historical deletion batch after reconnect.
        val removed = first.deleteMany(
            listOf("offline-2", "offline-4", "offline-8", "offline-24", "offline-24", "", "unknown"),
        )
        assertEquals(4, removed)
        assertEquals(24L, first.maxSeq())
        first.close()

        // Process death / app restart: deleted rows stay absent and the cursor stays durable.
        val reopened = MessageStore(context)
        try {
            val remainingIds = reopened.recent(100).map { it.id }.toSet()
            assertTrue(
                "deleted rows must not reappear from local storage",
                remainingIds.intersect(setOf("offline-2", "offline-4", "offline-8", "offline-24")).isEmpty(),
            )
            assertEquals(20, remainingIds.size)
            assertEquals(24L, reopened.maxSeq())

            // A lower-sequence replay must not move the persisted high-water mark backwards.
            reopened.upsert(message("late-replay", 19))
            assertEquals(24L, reopened.maxSeq())
        } finally {
            reopened.close()
        }
    }

    @Test
    fun deletedNewestRowsDoNotRewindCursorAcrossProcessRestartAndLargeBatch() {
        val first = MessageStore(context)
        (1L..320L).forEach { seq -> first.upsert(message("load-$seq", seq)) }
        assertEquals(320L, first.maxSeq())
        val deletedIds = (201L..320L).map { "load-$it" }
        assertEquals(120, first.deleteMany(deletedIds))
        assertEquals(320L, first.maxSeq())
        first.close()

        val reopened = MessageStore(context)
        try {
            assertEquals(200, reopened.recent(500).size)
            assertEquals(320L, reopened.maxSeq())
            reopened.upsert(message("late-old-frame", 199))
            assertEquals(320L, reopened.maxSeq())
            assertTrue(reopened.recent(500).none { it.id in deletedIds })
        } finally {
            reopened.close()
        }
    }

    @Test
    fun conversationSettingsAndMessagePayloadSurviveDatabaseReopen() {
        val first = MessageStore(context)
        first.upsert(
            ChatMessage(
                id = "roundtrip",
                chatId = "ai:test",
                sender = "mobile",
                ts = 123456L,
                seq = 77L,
                type = "text",
                payload = buildJsonObject {
                    put("text", JsonPrimitive("SQLite round trip"))
                    put("marker", JsonPrimitive("日本語"))
                },
                status = "delivered",
                reasoning = "reasoning",
                replyTo = "parent",
                senderId = "device-a",
            ),
        )
        first.close()

        val reopened = MessageStore(context)
        try {
            val restored = reopened.recent(10).single()
            assertEquals("roundtrip", restored.id)
            assertEquals(77L, restored.seq)
            assertEquals("SQLite round trip", restored.payload["text"].toString().trim('"'))
            assertEquals("\"日本語\"", restored.payload["marker"].toString())
            assertEquals("device-a", restored.senderId)
            assertEquals("delivered", restored.status)
            assertEquals(77L, reopened.maxSeq())
        } finally {
            reopened.close()
        }
    }

    @Test
    fun deletionBatchRollsBackEarlierRowsWhenOneDeleteFails() {
        val store = MessageStore(context)
        try {
            store.upsert(message("rollback-first", 1))
            store.upsert(message("rollback-second", 2))
            store.writableDatabase.execSQL(
                """
                CREATE TRIGGER reject_second_message_delete
                BEFORE DELETE ON messages
                WHEN OLD.id = 'rollback-second'
                BEGIN
                    SELECT RAISE(ABORT, 'forced deletion failure');
                END
                """.trimIndent(),
            )

            var failed = false
            try {
                store.deleteMany(listOf("rollback-first", "rollback-second"))
            } catch (_: android.database.sqlite.SQLiteException) {
                failed = true
            }

            assertTrue("the injected SQL failure must escape deleteMany", failed)
            assertEquals(
                setOf("rollback-first", "rollback-second"),
                store.recent(10).map { it.id }.toSet(),
            )
            assertEquals(2L, store.maxSeq())
        } finally {
            store.close()
        }
    }

    @Test
    fun concurrentUpsertsAndDeletionBatchesKeepRowsAndSyncCursorConsistent() {
        val store = MessageStore(context)
        val workers = 4
        val rowsPerWorker = 40
        val totalRows = workers * rowsPerWorker
        val executor = Executors.newFixedThreadPool(workers)
        val failures = ConcurrentLinkedQueue<Throwable>()

        try {
            val insertGate = CountDownLatch(1)
            val insertsDone = CountDownLatch(workers)
            repeat(workers) { worker ->
                executor.execute {
                    try {
                        check(insertGate.await(5, TimeUnit.SECONDS)) { "insert gate timed out" }
                        (1..rowsPerWorker).forEach { offset ->
                            val seq = worker * rowsPerWorker + offset
                            store.upsert(message("concurrent-$seq", seq.toLong()))
                        }
                    } catch (error: Throwable) {
                        failures.add(error)
                    } finally {
                        insertsDone.countDown()
                    }
                }
            }
            insertGate.countDown()
            assertTrue("concurrent inserts timed out", insertsDone.await(20, TimeUnit.SECONDS))
            failures.peek()?.let { throw AssertionError("concurrent insert failed", it) }
            assertEquals(totalRows, store.recent(totalRows + 1).size)
            assertEquals(totalRows.toLong(), store.maxSeq())

            val deleteGate = CountDownLatch(1)
            val deletesDone = CountDownLatch(workers)
            repeat(workers) { worker ->
                executor.execute {
                    try {
                        check(deleteGate.await(5, TimeUnit.SECONDS)) { "delete gate timed out" }
                        val firstSeq = worker * rowsPerWorker + 1
                        val ids = (firstSeq until firstSeq + rowsPerWorker / 2)
                            .map { "concurrent-$it" }
                        assertEquals(rowsPerWorker / 2, store.deleteMany(ids))
                    } catch (error: Throwable) {
                        failures.add(error)
                    } finally {
                        deletesDone.countDown()
                    }
                }
            }
            deleteGate.countDown()
            assertTrue("concurrent deletion batches timed out", deletesDone.await(20, TimeUnit.SECONDS))
            failures.peek()?.let { throw AssertionError("concurrent delete failed", it) }

            val remaining = store.recent(totalRows + 1)
            val expectedRemainingIds = (0 until workers).flatMap { worker ->
                val firstKeptSeq = worker * rowsPerWorker + rowsPerWorker / 2 + 1
                (firstKeptSeq..(worker + 1) * rowsPerWorker).map { "concurrent-$it" }
            }.toSet()
            assertEquals(totalRows / 2, remaining.size)
            assertEquals(expectedRemainingIds, remaining.map { it.id }.toSet())
            assertEquals(totalRows.toLong(), store.maxSeq())
        } finally {
            executor.shutdownNow()
            assertTrue("SQLite workers did not terminate", executor.awaitTermination(5, TimeUnit.SECONDS))
            store.close()
        }
    }

    @Test
    fun deletionSnapshotCheckpointCommitsWithFinalPageAndSurvivesReopenBeforeAck() {
        val first = MessageStore(context)
        try {
            first.upsert(message("snapshot-deleted-a", 1))
            first.upsert(message("snapshot-deleted-b", 2))
            first.upsert(message("snapshot-retained", 3))

            // First page is durable but must not advance the ACK cursor.
            assertEquals(1, first.applyDeletionBatch(listOf("snapshot-deleted-a")))
            assertEquals(null, first.deletionCheckpoint().generation)
            assertEquals(0L, first.deletionCheckpoint().sequence)

            // Final page commits its deletion and generation/cursor atomically.
            assertEquals(
                1,
                first.applyDeletionBatch(
                    listOf("snapshot-deleted-b"),
                    checkpointGeneration = "host-generation-1",
                    checkpointSequence = 17L,
                ),
            )
            assertEquals("host-generation-1", first.deletionCheckpoint().generation)
            assertEquals(17L, first.deletionCheckpoint().sequence)
        } finally {
            // Simulate process termination after local commit but before the network ACK.
            first.close()
        }

        val reopened = MessageStore(context)
        try {
            assertEquals("host-generation-1", reopened.deletionCheckpoint().generation)
            assertEquals(17L, reopened.deletionCheckpoint().sequence)
            assertEquals(setOf("snapshot-retained"), reopened.recent(20).map { it.id }.toSet())
            assertEquals(3L, reopened.maxSeq())
        } finally {
            reopened.close()
        }
    }

    @Test
    fun fullSyncPendingMarkerSurvivesRestartUntilHostAcknowledgesCompletion() {
        val first = MessageStore(context)
        try {
            first.setFullSyncPending(true)
            assertTrue(first.fullSyncPending())
        } finally {
            first.close()
        }

        val reopened = MessageStore(context)
        try {
            assertTrue(reopened.fullSyncPending())
            reopened.setFullSyncPending(false)
            assertTrue(!reopened.fullSyncPending())
        } finally {
            reopened.close()
        }

        val verified = MessageStore(context)
        try {
            assertTrue(!verified.fullSyncPending())
        } finally {
            verified.close()
        }
    }

    @Test
    fun serverSyncCursorAdvancesPastDeletedTailAndPersistsAcrossRestart() {
        val first = MessageStore(context)
        first.upsert(message("tail-1", 1))
        first.upsert(message("tail-2", 2))
        first.deleteMany(listOf("tail-2"))
        first.advanceMessageCursor(42L)
        assertEquals(42L, first.maxSeq())
        first.close()

        val reopened = MessageStore(context)
        try {
            assertEquals(42L, reopened.maxSeq())
            reopened.upsert(message("replayed-before-target", 41L))
            assertEquals(42L, reopened.maxSeq())
        } finally {
            reopened.close()
        }
    }

    @Test
    fun fullSyncSnapshotMergeCanPreserveLocalOnlyRowsAndTheHighWaterCursor() {
        val store = MessageStore(context)
        try {
            store.upsert(message("phone-only-last-copy", 12))
            store.upsert(message("shared-before-restore", 9))
            assertEquals("phone-only-last-copy", store.messageIdAtSeq(12L))
            assertEquals(12L, store.maxSeq())

            // A restored host snapshot is merged, not preceded by clearMessagesForFullSync().
            store.upsert(message("host-restored-first", 1))
            store.upsert(message("host-restored-cursor", 9))
            store.upsert(message("host-restored-tail", 10))

            val rows = store.recent(50)
            assertTrue(rows.any { it.id == "phone-only-last-copy" })
            assertTrue(rows.any { it.id == "shared-before-restore" })
            assertTrue(rows.any { it.id == "host-restored-first" })
            assertTrue(rows.any { it.id == "host-restored-tail" })
            assertEquals("phone-only-last-copy", store.messageIdAtSeq(12L))
            assertEquals(12L, store.maxSeq())
        } finally {
            store.close()
        }
    }

    @Test
    fun fullHistoryResetClearsRowsAndCursorBeforeAuthoritativeResync() {
        val store = MessageStore(context)
        try {
            store.upsert(message("stale-local-row", 99))
            store.applyDeletionBatch(emptyList(), "old-generation", 22L)
            assertEquals(99L, store.maxSeq())
            store.clearMessagesForFullSync()
            assertTrue(store.recent(10).isEmpty())
            assertEquals(0L, store.maxSeq())
            // The deletion generation is separate from the message sequence reset.
            assertEquals("old-generation", store.deletionCheckpoint().generation)
            assertEquals(22L, store.deletionCheckpoint().sequence)
        } finally {
            store.close()
        }
    }

    @Test
    fun versionOneDatabaseMigratesColumnsWithoutDroppingExistingRows() {
        val file = context.getDatabasePath("whalechat.db")
        file.parentFile?.mkdirs()
        val legacy = android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(file, null)
        try {
            legacy.execSQL(
                """CREATE TABLE messages (
                    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, sender TEXT NOT NULL,
                    ts INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
                    payload TEXT NOT NULL, status TEXT NOT NULL, reasoning TEXT, reply_to TEXT
                )""".trimIndent(),
            )
            legacy.execSQL(
                """CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0
                )""".trimIndent(),
            )
            legacy.execSQL(
                "INSERT INTO messages(id, chat_id, sender, ts, seq, type, payload, status) VALUES('legacy-row', 'chat', 'host', 10, 7, 'text', '{\"text\":\"kept\"}', 'delivered')",
            )
            legacy.execSQL(
                "INSERT INTO conversations(id, title, kind, role, updated_at) VALUES('legacy-chat', 'Legacy', 'chat', '', 10)",
            )
            legacy.version = 1
        } finally {
            legacy.close()
        }

        val migrated = MessageStore(context)
        try {
            assertEquals(5, migrated.readableDatabase.version)
            assertEquals("legacy-row", migrated.recent(10).single().id)
            assertEquals(7L, migrated.maxSeq())
            val messageColumns = migrated.readableDatabase.rawQuery("PRAGMA table_info(messages)", null).use { c ->
                buildSet { while (c.moveToNext()) add(c.getString(c.getColumnIndexOrThrow("name"))) }
            }
            val conversationColumns = migrated.readableDatabase.rawQuery("PRAGMA table_info(conversations)", null).use { c ->
                buildSet { while (c.moveToNext()) add(c.getString(c.getColumnIndexOrThrow("name"))) }
            }
            assertTrue("sender_id migration missing", "sender_id" in messageColumns)
            assertTrue("persona migration missing", "persona" in conversationColumns)
            assertTrue("language migration missing", "language" in conversationColumns)
            assertTrue("auto_translate migration missing", "auto_translate" in conversationColumns)
            assertEquals("legacy-chat", migrated.conversations().single().id)
        } finally {
            migrated.close()
        }
    }

    @Test
    fun pendingOutgoingMessagesBecomeRetryableAfterProcessRestart() {
        val first = MessageStore(context)
        first.upsert(message("pending-before-kill", 1).copy(sender = "mobile", status = "sending"))
        first.close()

        val reopened = MessageStore(context)
        try {
            assertEquals(1, reopened.recoverPendingOutgoing())
            assertEquals("failed", reopened.recent(10).single().status)
            assertEquals(0, reopened.recoverPendingOutgoing())
            assertEquals(1L, reopened.maxSeq())
        } finally {
            reopened.close()
        }
    }

    @Test
    fun emptyOrDuplicateDeletionIdsAreSafeAndIdempotent() {
        val store = MessageStore(context)
        try {
            store.upsert(message("one", 1))
            assertEquals(0, store.deleteMany(listOf("", " ", "missing")))
            assertEquals(1, store.deleteMany(listOf("one", "one")))
            assertEquals(0, store.deleteMany(listOf("one")))
            assertEquals(1L, store.maxSeq())
        } finally {
            store.close()
        }
    }
}
