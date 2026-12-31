package com.whalechat.whalechat.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.whalechat.whalechat.protocol.ChatMessage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The CI workflow runs seed, executes adb am force-stop, then runs verify in a fresh
 * instrumentation invocation. This validates package force-stop/relaunch, not only
 * killing a secondary service process.
 */
@RunWith(AndroidJUnit4::class)
class ForceStopRecoveryInstrumentedTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun message(id: String, sequence: Long, sender: String = "host", status: String = "delivered") =
        ChatMessage(
            id = id,
            chatId = "force-stop-chat",
            sender = sender,
            ts = sequence * 1000L,
            seq = sequence,
            type = "text",
            payload = buildJsonObject { put("text", JsonPrimitive(id)) },
            status = status,
        )

    @Test
    fun seedPersistentStateBeforeForceStop() {
        AppPrefs(context).clearPairing()
        context.deleteDatabase("whalechat.db")
        val store = MessageStore(context)
        try {
            store.upsert(message("force-stop-retained", 1L))
            store.upsert(message("force-stop-deleted", 2L))
            store.upsert(message("force-stop-pending", 3L, sender = "mobile", status = "sending"))
            assertEquals(
                1,
                store.applyDeletionBatch(
                    listOf("force-stop-deleted"),
                    checkpointGeneration = "force-stop-generation",
                    checkpointSequence = 77L,
                ),
            )
            store.setFullSyncPending(true)
        } finally {
            store.close()
        }
    }

    @Test
    fun verifyPersistentStateAfterForceStop() {
        val store = MessageStore(context)
        try {
            assertEquals("force-stop-generation", store.deletionCheckpoint().generation)
            assertEquals(77L, store.deletionCheckpoint().sequence)
            assertTrue(store.fullSyncPending())
            val messages = store.recent(20)
            assertTrue(messages.any { it.id == "force-stop-retained" })
            assertFalse(messages.any { it.id == "force-stop-deleted" })
            assertTrue(messages.any { it.id == "force-stop-pending" })
            // MainActivity -> Whale.init() ran after the package was relaunched and
            // already recovered pending outgoing rows before this verification process.
            assertEquals(0, store.recoverPendingOutgoing())
            assertEquals("failed", store.recent(20).single { it.id == "force-stop-pending" }.status)
        } finally {
            // MainActivity's Whale singleton may still hold its own open MessageStore.
            // Leave this database intact until the emulator is discarded.
            store.close()
        }
    }
}
