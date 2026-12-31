package com.whalechat.whalechat.data

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.whalechat.whalechat.protocol.ChatMessage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.FileInputStream
import java.util.concurrent.TimeUnit

/**
 * Exercises a real package force-stop and launcher restart inside one instrumentation
 * invocation. Keeping the test runner alive avoids Gradle uninstalling the target APK
 * between separately-filtered connectedAndroidTest invocations.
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

    private fun shell(command: String): String {
        val descriptor = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(command)
        return FileInputStream(descriptor.fileDescriptor).bufferedReader().use { it.readText() }
    }

    @Test
    fun persistentStateSurvivesRealPackageForceStopAndLauncherRestart() {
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

        // The instrumentation process belongs to the test APK, so force-stopping the
        // target package does not kill the test runner itself.
        shell("am force-stop com.whalechat.whalechat")
        val stoppedPid = shell("pidof com.whalechat.whalechat").trim()
        assertTrue("Target app process should be absent after force-stop, got: $stoppedPid", stoppedPid.isEmpty())

        val launchOutput = shell("am start -W -n com.whalechat.whalechat/.ui.MainActivity")
        assertTrue("MainActivity failed to launch: $launchOutput", launchOutput.contains("Status: ok"))

        var relaunchedPid = ""
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (System.nanoTime() < deadline && relaunchedPid.isEmpty()) {
            relaunchedPid = shell("pidof com.whalechat.whalechat").trim()
            if (relaunchedPid.isEmpty()) Thread.sleep(250)
        }
        assertFalse("Target app process did not return after launcher restart", relaunchedPid.isEmpty())

        // MainActivity -> Whale.init() recovers pending outgoing rows on startup.
        val recovered = MessageStore(context)
        try {
            assertEquals("force-stop-generation", recovered.deletionCheckpoint().generation)
            assertEquals(77L, recovered.deletionCheckpoint().sequence)
            assertTrue(recovered.fullSyncPending())
            val messages = recovered.recent(20)
            assertTrue(messages.any { it.id == "force-stop-retained" })
            assertFalse(messages.any { it.id == "force-stop-deleted" })
            assertTrue(messages.any { it.id == "force-stop-pending" })
            assertEquals(0, recovered.recoverPendingOutgoing())
            assertEquals("failed", recovered.recent(20).single { it.id == "force-stop-pending" }.status)
        } finally {
            recovered.close()
        }
    }
}
