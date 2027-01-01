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
import javax.crypto.spec.SecretKeySpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AppPrefsRecoveryTest {
    private val context: Application = RuntimeEnvironment.getApplication()
    private val testKey = SecretKeySpec(ByteArray(32) { (it + 1).toByte() }, "AES")
    private fun prefs() = AppPrefs(context, testKey)

    @Before
    fun clearPreferences() {
        context.getSharedPreferences("whalechat", 0).edit().clear().commit()
    }

    @Test
    fun sessionKeyMustDecodeToExactly64BytesAndCorruptValueIsRemoved() {
        val prefs = prefs()
        prefs.deviceId = "device"
        prefs.hostPublicKey = "host-key"
        prefs.host = "127.0.0.1"
        prefs.masterKey = "not-base64!"

        assertNull(prefs.master())
        assertNull(prefs().masterKey)
    }

    @Test
    fun validSessionKeySurvivesNewPrefsInstance() {
        val expected = ByteArray(64) { (it * 3).toByte() }
        prefs().saveMaster(expected)
        assertArrayEquals(expected, prefs().master())
    }

    @Test
    fun invalidPrivateIdentityIsRegeneratedAndPersisted() {
        val raw = context.getSharedPreferences("whalechat", 0)
        raw.edit().putString("identity", "invalid-key").commit()
        val prefs = prefs()

        val first = prefs.privateKey()
        val second = prefs().privateKey()

        assertEquals(32, first.size)
        assertArrayEquals(first, second)
        assertNull(raw.getString("identity", null))
        assertTrue(!raw.getString("identity.enc", null).isNullOrBlank())
        assertTrue(raw.getString("identity.enc", null) != Base64.encode(first))
    }

    @Test
    fun clearingPairingRemovesAllAuthenticationMaterialDurably() {
        val prefs = prefs()
        prefs.deviceId = "device"
        prefs.hostPublicKey = "host"
        prefs.host = "127.0.0.1"
        prefs.tlsCertSha256Fingerprint = "a".repeat(64)
        prefs.saveMaster(ByteArray(64) { 7 })
        assertTrue(prefs.paired)

        prefs().clearPairing()
        val reopened = prefs()
        assertTrue(!reopened.paired)
        assertNull(reopened.deviceId)
        assertNull(reopened.hostPublicKey)
        assertNull(reopened.tlsCertSha256Fingerprint)
        assertNull(reopened.masterKey)
    }
    @Test
    fun startupMigrationMovesLegacyIdentityAndMasterIntoEncryptedPreferences() {
        val raw = context.getSharedPreferences("whalechat", 0)
        val identity = Base64.encode(ByteArray(32) { (it + 3).toByte() })
        val master = Base64.encode(ByteArray(64) { (it + 5).toByte() })
        raw.edit().putString("identity", identity).putString("masterKey", master).commit()

        val prefs = prefs()
        prefs.migrateLegacySecrets()

        assertNull(raw.getString("identity", null))
        assertNull(raw.getString("masterKey", null))
        assertTrue(!raw.getString("identity.enc", null).isNullOrBlank())
        assertTrue(!raw.getString("masterKey.enc", null).isNullOrBlank())
        assertArrayEquals(ByteArray(64) { (it + 5).toByte() }, prefs.master())
    }

    @Test
    fun invalidatedIdentityCiphertextIsRemovedBeforeANewPairingCanBeSaved() {
        val raw = context.getSharedPreferences("whalechat", 0)
        raw.edit()
            .putString("identity.enc", "not-valid-ciphertext")
            .putString("deviceId", "old-device")
            .putString("hostPublicKey", "old-host")
            .putString("tlsCertSha256Fingerprint", "a".repeat(64))
            .commit()

        val prefs = prefs()
        prefs.migrateLegacySecrets()
        assertNull(raw.getString("identity.enc", null))
        assertNull(raw.getString("deviceId", null))

        val nextIdentity = prefs.privateKey()
        prefs.host = "192.168.1.20"
        prefs.hostPublicKey = "new-host"
        prefs.tlsCertSha256Fingerprint = "b".repeat(64)
        assertEquals(32, nextIdentity.size)
        assertEquals("new-host", prefs.hostPublicKey)
        assertEquals("b".repeat(64), prefs.tlsCertSha256Fingerprint)
        assertArrayEquals(nextIdentity, prefs.privateKey())
        assertEquals("new-host", prefs.hostPublicKey)
    }

    @Test
    fun hostSyncCursorPersistsSeparatelyAndIsClearedWhenPairingIsRemoved() {
        val prefs = prefs()
        prefs.hostSyncCursor = 7L
        assertEquals(7L, prefs.hostSyncCursor)

        val reopened = AppPrefs(context)
        assertEquals(7L, reopened.hostSyncCursor)

        reopened.clearPairing()
        assertEquals(0L, reopened.hostSyncCursor)
    }

    @Test
    fun legacyPairingWithoutTlsFingerprintIsNotConsideredPaired() {
        val prefs = prefs()
        prefs.deviceId = "legacy-device"
        prefs.hostPublicKey = "legacy-host-key"
        prefs.host = "192.168.1.20"

        assertTrue(!prefs.paired)
    }

}
