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
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.whalechat.whalechat.protocol.ChatMessage
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class OsProcessRecoveryInstrumentedTest {
    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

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

    private fun bindProbe(): Triple<LinkedBlockingQueue<Messenger>, ServiceConnection, CountDownLatch> {
        val component = ComponentName(context, RecoveryProbeService::class.java)
        // Ensure the debug manifest actually registered the service in the target APK.
        context.packageManager.getServiceInfo(component, 0)
        val connected = CountDownLatch(1)
        val remotes = LinkedBlockingQueue<Messenger>()
        val bindingFailure = AtomicReference<String?>(null)
        val disconnected = CountDownLatch(1)
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: android.os.IBinder) {
                remotes.offer(Messenger(binder))
                connected.countDown()
            }
            override fun onServiceDisconnected(name: ComponentName) {
                Log.i("WhaleRecovery", "probe disconnected: " + name)
                disconnected.countDown()
            }
            override fun onBindingDied(name: ComponentName) {
                bindingFailure.set("binding died: " + name)
                connected.countDown()
            }
            override fun onNullBinding(name: ComponentName) {
                bindingFailure.set("service returned a null binder: " + name)
                connected.countDown()
            }
        }
        val intent = Intent().setComponent(component)
        // BIND_AUTO_CREATE alone does not promise that Android will recreate a
        // process-killed bound-only service. Start it as START_STICKY first, then
        // bind; the OS must recreate this started service after Process.killProcess.
        assertNotNull("recovery probe startService returned null", context.startService(intent))
        assertTrue(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
        assertTrue(
            "recovery probe service did not bind (" + (bindingFailure.get() ?: "no callback") + "); package=" + context.packageName +
                "; process=" + Process.myPid() + "; see CI android-instrumentation-logcat artifact",
            connected.await(90, TimeUnit.SECONDS),
        )
        assertTrue("recovery probe returned no binder: " + bindingFailure.get(), remotes.peek() != null)
        return Triple(remotes, connection, disconnected)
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

        var probeConnection: ServiceConnection? = null
        try {
            val (remotes, connection, disconnected) = bindProbe()
            probeConnection = connection
            val firstRemote = requireNotNull(remotes.poll(1, TimeUnit.SECONDS))
            val committed = request(firstRemote, RecoveryProbeService.APPLY_DELETION)
            assertTrue(committed.data.getBoolean("committed"))
            val killedPid = committed.arg1
            assertTrue("probe must run in a separate Android process", killedPid > 0 && killedPid != Process.myPid())

            // Kill the real :recovery_probe process after SQLite commit and before any
            // simulated network ACK. The instrumentation process remains alive.
            Process.killProcess(killedPid)

            // Keep the original binding alive. After Binder death, Android must
            // recreate the START_STICKY service itself; do not call startService(),
            // bindService() again, or otherwise mask a failed OS restart.
            assertTrue(
                "Android did not report the killed service process through Binder death",
                disconnected.await(30, TimeUnit.SECONDS),
            )
            Log.i("WhaleRecovery", "observed SIGKILL for pid=$killedPid; waiting for START_STICKY OS restart")
            // CI evidence showed ActivityManager applying a restart backoff above 120s.
            // Allow 180s for that system-managed restart while retaining a hard bound.
            val restartedRemote = remotes.poll(180, TimeUnit.SECONDS)
            assertNotNull(
                "Android did not automatically restart the START_STICKY service within 180s; " +
                    "see CI android-instrumentation-logcat artifact",
                restartedRemote,
            )
            val restored = request(requireNotNull(restartedRemote), RecoveryProbeService.VERIFY_RECOVERY)
            assertEquals("os-kill-generation", restored.data.getString("generation"))
            assertEquals(123L, restored.data.getLong("sequence"))
            assertFalse("committed deletion must survive OS process death", restored.data.getBoolean("messagePresent"))
            assertTrue("service must have restarted in a new process", restored.arg1 != killedPid)
        } finally {
            probeConnection?.let { runCatching { context.unbindService(it) } }
            context.deleteDatabase("whalechat.db")
        }
    }
}
