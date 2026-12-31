package com.whalechat.whalechat.data

import android.app.Application
import com.whalechat.whalechat.protocol.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AppPrefsRecoveryTest {
    private val context: Application = RuntimeEnvironment.getApplication()

    @Before
    fun clearPreferences() {
        context.getSharedPreferences("whalechat", 0).edit().clear().commit()
    }

    @Test
    fun sessionKeyMustDecodeToExactly64BytesAndCorruptValueIsRemoved() {
        val prefs = AppPrefs(context)
        prefs.deviceId = "device"
        prefs.hostPublicKey = "host-key"
        prefs.host = "127.0.0.1"
        prefs.masterKey = "not-base64!"

        assertNull(prefs.master())
        assertNull(AppPrefs(context).masterKey)
    }

    @Test
    fun validSessionKeySurvivesNewPrefsInstance() {
        val expected = ByteArray(64) { (it * 3).toByte() }
        AppPrefs(context).saveMaster(expected)
        assertArrayEquals(expected, AppPrefs(context).master())
    }

    @Test
    fun invalidPrivateIdentityIsRegeneratedAndPersisted() {
        val raw = context.getSharedPreferences("whalechat", 0)
        raw.edit().putString("identity", "invalid-key").commit()
        val prefs = AppPrefs(context)

        val first = prefs.privateKey()
        val second = AppPrefs(context).privateKey()

        assertEquals(32, first.size)
        assertArrayEquals(first, second)
        assertNull(raw.getString("identity", null))
        assertTrue(!raw.getString("identity.enc", null).isNullOrBlank())
        assertArrayEquals(first, Base64.decode(AppPrefs(context).let {
            // Read through the encrypted preference API; raw SharedPreferences must not expose the key.
            Base64.encode(it.privateKey())
        }))
    }

    @Test
    fun clearingPairingRemovesAllAuthenticationMaterialDurably() {
        val prefs = AppPrefs(context)
        prefs.deviceId = "device"
        prefs.hostPublicKey = "host"
        prefs.host = "127.0.0.1"
        prefs.saveMaster(ByteArray(64) { 7 })
        assertTrue(prefs.paired)

        AppPrefs(context).clearPairing()
        val reopened = AppPrefs(context)
        assertTrue(!reopened.paired)
        assertNull(reopened.deviceId)
        assertNull(reopened.hostPublicKey)
        assertNull(reopened.masterKey)
    }
}
