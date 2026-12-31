package com.whalechat.whalechat.data

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.whalechat.whalechat.protocol.ChatMessage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class MessageStoreRecoveryInstrumentedTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun message(id: String, sequence: Long) = ChatMessage(
        id = id,
        chatId = "chat",
        sender = "host",
        ts = sequence * 1000L,
        seq = sequence,
        type = "text",
        payload = buildJsonObject { put("text", JsonPrimitive("instrumented-$id")) },
    )

    @Test
    fun walCommitSurvivesCloseAndReopenAtDeletionAckBoundary() {
        context.deleteDatabase("whalechat.db")
        val first = MessageStore(context)
        assertTrue("SQLite WAL must be enabled for durable local sync", first.writableDatabase.isWriteAheadLoggingEnabled)
        (1L..12L).forEach { first.upsert(message("device-row-$it", it)) }
        assertEquals(
            4,
            first.applyDeletionBatch(
                listOf("device-row-2", "device-row-4", "device-row-6", "device-row-12"),
                checkpointGeneration = "host-gen-emulator",
                checkpointSequence = 41L,
            ),
        )
        first.close()

        val restored = MessageStore(context)
        try {
            assertEquals(41L, restored.deletionCheckpoint().sequence)
            assertEquals("host-gen-emulator", restored.deletionCheckpoint().generation)
            assertEquals(12L, restored.maxSeq())
            assertEquals(8, restored.recent(30).size)
            assertTrue(restored.recent(30).none { it.id in setOf("device-row-2", "device-row-4", "device-row-6", "device-row-12") })
        } finally {
            restored.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun fullSyncPendingMarkerSurvivesDatabaseReopenUntilHostAck() {
        context.deleteDatabase("whalechat.db")
        val first = MessageStore(context)
        try {
            first.setFullSyncPending(true)
        } finally {
            first.close()
        }
        val reopened = MessageStore(context)
        try {
            assertTrue(reopened.fullSyncPending())
            reopened.setFullSyncPending(false)
        } finally {
            reopened.close()
        }
        val verified = MessageStore(context)
        try {
            assertTrue(!verified.fullSyncPending())
        } finally {
            verified.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun serverCursorPersistsEvenWhenTheHighestMessageRowWasDeleted() {
        context.deleteDatabase("whalechat.db")
        val store = MessageStore(context)
        try {
            store.upsert(message("message-tail", 9L))
            store.deleteMany(listOf("message-tail"))
            store.advanceMessageCursor(77L)
        } finally {
            store.close()
        }
        val reopened = MessageStore(context)
        try {
            assertEquals(77L, reopened.maxSeq())
            assertTrue(reopened.recent(10).isEmpty())
        } finally {
            reopened.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun independentSqliteConnectionsWaitForWriterTransactionAndCommit() {
        context.deleteDatabase("whalechat.db")
        val store = MessageStore(context)
        store.writableDatabase
        val path = context.getDatabasePath("whalechat.db").path
        val blocker = SQLiteDatabase.openDatabase(path, null, SQLiteDatabase.OPEN_READWRITE)
        val contender = SQLiteDatabase.openDatabase(path, null, SQLiteDatabase.OPEN_READWRITE)
        val executor = Executors.newSingleThreadExecutor()
        val started = CountDownLatch(1)
        val done = CountDownLatch(1)
        val errors = java.util.concurrent.ConcurrentLinkedQueue<Throwable>()
        try {
            blocker.beginTransaction()
            executor.execute {
                try {
                    started.countDown()
                    contender.execSQL("UPDATE app_meta SET value = value + 1 WHERE key = 'message_seq'")
                } catch (error: Throwable) {
                    errors.add(error)
                } finally {
                    done.countDown()
                }
            }
            assertTrue("competing SQLite connection did not start", started.await(5, TimeUnit.SECONDS))
            Thread.sleep(400)
            assertEquals("second writer should wait for the first transaction", 1L, done.count)
            blocker.setTransactionSuccessful()
            blocker.endTransaction()
            assertTrue("second connection did not commit after lock release", done.await(10, TimeUnit.SECONDS))
            errors.peek()?.let { throw AssertionError("independent SQLite connection failed", it) }
            assertEquals(1L, store.maxSeq())
        } finally {
            if (blocker.inTransaction()) blocker.endTransaction()
            executor.shutdownNow()
            executor.awaitTermination(10, TimeUnit.SECONDS)
            contender.close()
            blocker.close()
            store.close()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun concurrentSqliteUpsertsAndDeletionBatchesRemainConsistentAcrossConnections() {
        context.deleteDatabase("whalechat.db")
        val writers = 4
        val perWriter = 12
        // Every worker owns a distinct SQLiteOpenHelper/SQLiteDatabase connection.
        // A fifth independent connection performs concurrent WAL reads.
        val stores = (0..writers).map { MessageStore(context) }
        stores.forEach { it.writableDatabase }
        val executor = Executors.newFixedThreadPool(writers + 1)
        val start = CountDownLatch(1)
        val writersDone = CountDownLatch(writers)
        val done = CountDownLatch(writers + 1)
        val errors = java.util.concurrent.ConcurrentLinkedQueue<Throwable>()
        try {
            repeat(writers) { worker ->
                executor.execute {
                    try {
                        check(start.await(10, TimeUnit.SECONDS))
                        val writerStore = stores[worker]
                        (1..perWriter).forEach { offset ->
                            val sequence = worker * perWriter + offset
                            writerStore.upsert(message("device-concurrent-$sequence", sequence.toLong()))
                        }
                        val first = worker * perWriter + 1
                        val toDelete = (first until first + perWriter / 2)
                            .map { "device-concurrent-$it" }
                        assertEquals(perWriter / 2, writerStore.deleteMany(toDelete))
                    } catch (error: Throwable) {
                        errors.add(error)
                    } finally {
                        writersDone.countDown()
                        done.countDown()
                    }
                }
            }
            executor.execute {
                try {
                    check(start.await(10, TimeUnit.SECONDS))
                    val readerStore = stores[writers]
                    while (writersDone.count > 0) {
                        readerStore.recent(100)
                        Thread.yield()
                    }
                } catch (error: Throwable) {
                    errors.add(error)
                } finally {
                    done.countDown()
                }
            }
            start.countDown()
            assertTrue(
                "parallel multi-connection SQLite operations timed out; completed=" +
                    (writers + 1 - done.count) + "; errors=" +
                    errors.joinToString { it.message ?: it.javaClass.simpleName },
                done.await(60, TimeUnit.SECONDS),
            )
            errors.peek()?.let { throw AssertionError("parallel multi-connection SQLite operation failed", it) }
            val survivors = stores[0].recent(200).map { it.id }.toSet()
            val expected = (0 until writers).flatMap { worker ->
                val firstKept = worker * perWriter + perWriter / 2 + 1
                (firstKept..(worker + 1) * perWriter).map { "device-concurrent-$it" }
            }.toSet()
            assertEquals(expected, survivors)
            assertEquals((writers * perWriter).toLong(), stores[0].maxSeq())
        } finally {
            executor.shutdownNow()
            executor.awaitTermination(30, TimeUnit.SECONDS)
            stores.forEach { it.close() }
            context.deleteDatabase("whalechat.db")
        }
    }
}
