package com.whalechat.whalechat.data

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.util.Log

/**
 * Debug-only remote-process probe used by instrumentation to prove SQLite durability
 * across an actual Android process kill, not merely SQLiteOpenHelper.close().
 */
class RecoveryProbeService : Service() {
    override fun onCreate() {
        super.onCreate()
        Log.i("WhaleRecovery", "probe onCreate pid=" + Process.myPid())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i("WhaleRecovery", "probe onStartCommand pid=" + Process.myPid() + " startId=" + startId)
        // A started sticky service is eligible for Android's documented process
        // recreation after an OS process kill while a client remains bound.
        return START_STICKY
    }

    private val messenger by lazy {
        Messenger(
            Handler(Looper.getMainLooper()) { request ->
                val replyTo = request.replyTo
                Log.i("WhaleRecovery", "probe command=" + request.what + " pid=" + Process.myPid())
                if (replyTo != null) {
                    val response = Message.obtain()
                    response.what = request.what
                    response.arg1 = Process.myPid()
                    val store = MessageStore(this)
                    try {
                        when (request.what) {
                            APPLY_DELETION -> {
                                store.applyDeletionBatch(
                                    listOf("os-kill-target"),
                                    checkpointGeneration = "os-kill-generation",
                                    checkpointSequence = 123L,
                                )
                                response.data = android.os.Bundle().apply { putBoolean("committed", true) }
                            }
                            VERIFY_RECOVERY -> {
                                val checkpoint = store.deletionCheckpoint()
                                response.data = android.os.Bundle().apply {
                                    putString("generation", checkpoint.generation)
                                    putLong("sequence", checkpoint.sequence)
                                    putBoolean("messagePresent", store.recent(50).any { it.id == "os-kill-target" })
                                }
                            }
                        }
                    } catch (error: Throwable) {
                        response.data = android.os.Bundle().apply { putString("error", error.message ?: error.javaClass.simpleName) }
                    } finally {
                        store.close()
                    }
                    runCatching { replyTo.send(response) }
                }
                true
            },
        )
    }

    override fun onBind(intent: Intent?): IBinder {
        Log.i("WhaleRecovery", "probe onBind pid=" + Process.myPid())
        return messenger.binder
    }

    companion object {
        const val APPLY_DELETION = 1
        const val VERIFY_RECOVERY = 2
    }
}
