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
