package com.whalechat.whalechat.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.whalechat.whalechat.protocol.Base64
import com.whalechat.whalechat.protocol.Crypto
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AppPrefsKeyMaterialInstrumentedTest {
    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Before
    fun clearPreferences() {
        context.deleteSharedPreferences("whalechat")
    }

    @Test
    fun longTermAndSessionKeysAreEncryptedAndSurviveReopen() {
        val prefs = AppPrefs(context)
        val privateKey = prefs.privateKey()
        val masterKey = ByteArray(64) { it.toByte() }
        prefs.saveMaster(masterKey)

        val raw = context.getSharedPreferences("whalechat", Context.MODE_PRIVATE)
        assertNull(raw.getString("identity", null))
        assertNotNull(raw.getString("identity.enc", null))
        assertNull(raw.getString("masterKey", null))
        assertNotNull(raw.getString("masterKey.enc", null))

        val reopened = AppPrefs(context)
        assertArrayEquals(privateKey, reopened.privateKey())
        assertArrayEquals(masterKey, reopened.master())
    }

    @Test
    fun legacyPlaintextKeyMaterialIsMigratedAndRemoved() {
        val privateKey = Crypto.generatePrivateKey()
        val masterKey = ByteArray(64) { (it * 3).toByte() }
        val raw = context.getSharedPreferences("whalechat", Context.MODE_PRIVATE)
        raw.edit()
            .putString("identity", Base64.encode(privateKey))
            .putString("masterKey", Base64.encode(masterKey))
            .commit()

        val prefs = AppPrefs(context)
        assertArrayEquals(privateKey, prefs.privateKey())
        assertArrayEquals(masterKey, prefs.master())

        assertNull(raw.getString("identity", null))
        assertNotNull(raw.getString("identity.enc", null))
        assertNull(raw.getString("masterKey", null))
        assertNotNull(raw.getString("masterKey.enc", null))
    }

    @Test
    fun authenticatedCiphertextCannotBeSwappedBetweenKeyFields() {
        val prefs = AppPrefs(context)
        val originalIdentity = prefs.privateKey()
        prefs.deviceId = "test-device"
        prefs.hostPublicKey = Base64.encode(ByteArray(32) { 5 })
        prefs.host = "127.0.0.1"
        prefs.saveMaster(ByteArray(64) { 11 })

        val raw = context.getSharedPreferences("whalechat", Context.MODE_PRIVATE)
        val sessionCiphertext = raw.getString("masterKey.enc", null)!!
        raw.edit().putString("identity.enc", sessionCiphertext).commit()

        // AES-GCM AAD binds each ciphertext to its preference key. A swap must
        // invalidate the wrapping key and clear the stale pairing, not reuse it.
        val recovered = AppPrefs(context)
        val replacementIdentity = recovered.privateKey()
        assertNull(recovered.deviceId)
        assertNull(recovered.hostPublicKey)
        assertNull(recovered.masterKey)
        assertFalse(originalIdentity.contentEquals(replacementIdentity))
    }

    @Test
    fun clearingPairingRemovesEncryptedSessionSecretButKeepsDeviceIdentity() {
        val prefs = AppPrefs(context)
        val privateKey = prefs.privateKey()
        prefs.deviceId = "test-device"
        prefs.hostPublicKey = Base64.encode(ByteArray(32) { 7 })
        prefs.host = "127.0.0.1"
        prefs.saveMaster(ByteArray(64) { 9 })

        prefs.clearPairing()

        val raw = context.getSharedPreferences("whalechat", Context.MODE_PRIVATE)
        assertNull(raw.getString("masterKey.enc", null))
        assertNull(prefs.master())
        assertArrayEquals(privateKey, prefs.privateKey())
    }
}
