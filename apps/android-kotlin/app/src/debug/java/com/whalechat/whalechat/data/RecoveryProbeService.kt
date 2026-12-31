package com.whalechat.whalechat.data

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process

/**
 * Debug-only remote-process probe used by instrumentation to prove SQLite durability
 * across an actual Android process kill, not merely SQLiteOpenHelper.close().
 */
class RecoveryProbeService : Service() {
    private val messenger by lazy {
        Messenger(
            Handler(Looper.getMainLooper()) { request ->
                val replyTo = request.replyTo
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

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    companion object {
        const val APPLY_DELETION = 1
        const val VERIFY_RECOVERY = 2
    }
}
