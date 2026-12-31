package com.whalechat.whalechat.data

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class OsProcessRecoveryInstrumentedTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun request(remote: Messenger, command: Int): Message {
        val response = AtomicReference<Message?>()
        val latch = CountDownLatch(1)
        val reply = Messenger(Handler(Looper.getMainLooper()) { message ->
            response.set(Message.obtain(message))
            latch.countDown()
            true
        })
        remote.send(Message.obtain(null, command).apply { replyTo = reply })
        assertTrue("recovery probe response timed out", latch.await(10, TimeUnit.SECONDS))
        return requireNotNull(response.get()).also {
            val error = it.data?.getString("error")
            assertEquals("probe error: $error", null, error)
        }
    }

    private fun bindProbe(): Pair<Messenger, ServiceConnection> {
        val connected = CountDownLatch(1)
        val remote = AtomicReference<Messenger?>()
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: android.os.IBinder) {
                remote.set(Messenger(binder))
                connected.countDown()
            }
            override fun onServiceDisconnected(name: ComponentName) = Unit
        }
        assertTrue(context.bindService(Intent(context, RecoveryProbeService::class.java), connection, Context.BIND_AUTO_CREATE))
        assertTrue("recovery probe service did not bind", connected.await(10, TimeUnit.SECONDS))
        return requireNotNull(remote.get()) to connection
    }

    @Test
    fun committedDeletionCheckpointSurvivesActualAndroidProcessKillBeforeAck() {
        context.deleteDatabase("whalechat.db")
        val seed = MessageStore(context)
        seed.upsert(
            ChatMessage(
                id = "os-kill-target",
                chatId = "chat",
                sender = "host",
                ts = 1L,
                seq = 1L,
                type = "text",
                payload = buildJsonObject { put("text", JsonPrimitive("must disappear")) },
            ),
        )
        seed.close()

        var firstConnection: ServiceConnection? = null
        var secondConnection: ServiceConnection? = null
        try {
            val (firstRemote, connection) = bindProbe()
            firstConnection = connection
            val committed = request(firstRemote, RecoveryProbeService.APPLY_DELETION)
            assertTrue(committed.data.getBoolean("committed"))
            val killedPid = committed.arg1
            assertTrue("probe must run in a separate Android process", killedPid > 0 && killedPid != Process.myPid())

            // Kill the real :recovery_probe process after SQLite commit and before any
            // simulated network ACK. The instrumentation process remains alive.
            Process.killProcess(killedPid)
            context.unbindService(connection)
            firstConnection = null

            val (restartedRemote, restartedConnection) = bindProbe()
            secondConnection = restartedConnection
            val restored = request(restartedRemote, RecoveryProbeService.VERIFY_RECOVERY)
            assertEquals("os-kill-generation", restored.data.getString("generation"))
            assertEquals(123L, restored.data.getLong("sequence"))
            assertFalse("committed deletion must survive OS process death", restored.data.getBoolean("messagePresent"))
            assertTrue("service must have restarted in a new process", restored.arg1 != killedPid)
        } finally {
            firstConnection?.let { runCatching { context.unbindService(it) } }
            secondConnection?.let { runCatching { context.unbindService(it) } }
            context.deleteDatabase("whalechat.db")
        }
    }
}
