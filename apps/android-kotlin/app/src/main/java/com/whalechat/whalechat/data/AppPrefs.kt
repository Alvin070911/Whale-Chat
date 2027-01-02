package com.whalechat.whalechat.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.whalechat.whalechat.protocol.Base64
import com.whalechat.whalechat.protocol.Crypto
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** 本机设置：服务器地址、设备身份、配对状态。 */
class AppPrefs(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("whalechat", Context.MODE_PRIVATE)
    private var injectedTestKey: SecretKey? = null

    /** Robolectric unit tests inject a software AES key; device tests use the real Keystore. */
    internal constructor(context: Context, testKey: SecretKey) : this(context) {
        injectedTestKey = testKey
    }

    /**
     * Device-bound AES-GCM wrapping key. Long-term X25519 private material and the
     * paired session secret must never be stored as plaintext SharedPreferences values.
     * Android Keystore keeps this key outside the app's preference file.
     */
    private fun keystoreKey(): SecretKey {
        injectedTestKey?.let { return it }
        return synchronized(KEY_LOCK) {
            val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
            (keyStore.getKey(KEY_ALIAS, null) as? SecretKey) ?: run {
                val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
                generator.init(
                    KeyGenParameterSpec.Builder(
                        KEY_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .setRandomizedEncryptionRequired(true)
                        .build(),
                )
                generator.generateKey()
            }
        }
    }

    private fun encryptSecret(name: String, value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
        cipher.updateAAD(("whalechat/prefs/" + name + "/v1").toByteArray(Charsets.UTF_8))
        val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        return java.util.Base64.getEncoder().encodeToString(cipher.iv + encrypted)
    }

    private fun decryptSecret(name: String, value: String): String {
        val combined = java.util.Base64.getDecoder().decode(value)
        require(combined.size >= IV_BYTES + GCM_TAG_BYTES) { "加密密钥数据长度无效" }
        val iv = combined.copyOfRange(0, IV_BYTES)
        val encrypted = combined.copyOfRange(IV_BYTES, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(128, iv))
        cipher.updateAAD(("whalechat/prefs/" + name + "/v1").toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }

    private fun invalidateStoredKeyMaterial() {
        // A lost wrapping key makes both encrypted identities and paired secrets unrecoverable.
        // Remove every stale representation before creating a new identity.
        clearPairingMaterial()
        check(prefs.edit().remove("identity").remove("identity.enc").commit()) {
            "无法清除失效的本机身份密钥"
        }
        // Robolectric tests inject a software key and must not access the platform
        // AndroidKeyStore provider. Production always removes the invalidated alias.
        if (injectedTestKey == null) {
            synchronized(KEY_LOCK) {
                val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
                if (keyStore.containsAlias(KEY_ALIAS)) keyStore.deleteEntry(KEY_ALIAS)
            }
        }
    }

    /** Migrate legacy plaintext values once, then keep only authenticated ciphertext. */
    private fun readSecret(name: String): String? {
        val encrypted = prefs.getString("$name.enc", null)
        if (encrypted != null) {
            return runCatching { decryptSecret(name, encrypted) }.getOrElse {
                // A missing/invalidated Keystore key or modified ciphertext must not silently
                // create a new device identity while retaining the old pairing.
                invalidateStoredKeyMaterial()
                null
            }
        }

        val legacy = prefs.getString(name, null) ?: return null
        writeSecret(name, legacy)
        return legacy
    }

    private fun writeSecret(name: String, value: String?) {
        val editor = prefs.edit()
        if (value == null) {
            editor.remove("$name.enc").remove(name)
        } else {
            editor.putString("$name.enc", encryptSecret(name, value)).remove(name)
        }
        check(editor.commit()) { "无法安全保存本机密钥材料" }
    }

    private fun clearPairingMaterial() {
        prefs.edit()
            .remove("deviceId")
            .remove("hostPublicKey")
            .remove("tlsCertSha256Fingerprint")
            .remove("masterKey")
            .remove("masterKey.enc")
            .remove("hostSyncCursor")
            .commit()
    }

    /** Highest Host cursor fully confirmed by this device, independent of local-only rows. */
    var hostSyncCursor: Long
        get() = prefs.getLong("hostSyncCursor", 0L).coerceAtLeast(0L)
        set(value) {
            check(prefs.edit().putLong("hostSyncCursor", value.coerceAtLeast(0L)).commit()) {
                "无法保存主机同步游标"
            }
        }

    var host: String
        get() = prefs.getString("host", "") ?: ""
        set(value) = prefs.edit().putString("host", value).apply()

    var port: Int
        get() = prefs.getInt("port", 47800)
        set(value) = prefs.edit().putInt("port", value).apply()

    var deviceName: String
        get() = prefs.getString("deviceName", android.os.Build.MODEL) ?: "手机"
        set(value) = prefs.edit().putString("deviceName", value).apply()

    var deviceId: String?
        get() = prefs.getString("deviceId", null)
        // Identity is required to reconnect to the paired host; persist synchronously.
        set(value) { prefs.edit().putString("deviceId", value).commit() }

    var hostPublicKey: String?
        get() = prefs.getString("hostPublicKey", null)
        set(value) { prefs.edit().putString("hostPublicKey", value).commit() }

    /** SHA-256 of the exact host TLS certificate scanned from the pairing QR. */
    var tlsCertSha256Fingerprint: String?
        get() = prefs.getString("tlsCertSha256Fingerprint", null)
        set(value) { prefs.edit().putString("tlsCertSha256Fingerprint", value?.lowercase(java.util.Locale.ROOT)).commit() }

    /** 任意键值：给公告已读这类小状态用。 */
    fun getString(key: String, fallback: String): String = prefs.getString(key, fallback) ?: fallback

    fun putString(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }

    /** 64 字节会话密钥（base64），配对后保存，重连时直接用。 */
    var masterKey: String?
        get() {
            val hadStoredKey = prefs.contains("masterKey.enc") || prefs.contains("masterKey")
            val value = readSecret("masterKey")
            if (value == null && hadStoredKey) clearPairingMaterial()
            return value
        }
        // The session key must survive abrupt process death after pairing, but only as ciphertext.
        set(value) = writeSecret("masterKey", value)

    /** 置顶的会话 id（逗号分隔）。 */
    var pinnedIds: Set<String>
        get() = (prefs.getString("pinnedIds", "") ?: "").split(",").filter { it.isNotBlank() }.toSet()
        set(value) = prefs.edit().putString("pinnedIds", value.joinToString(",")).apply()

    /** 昵称 / 签名 / 鲸聊号（"我的"页用）。 */
    var nickname: String
        get() = prefs.getString("nickname", "") ?: ""
        set(value) = prefs.edit().putString("nickname", value).apply()

    var signature: String
        get() = prefs.getString("signature", "") ?: ""
        set(value) = prefs.edit().putString("signature", value).apply()

    /** 鲸聊号：没有就按设备 id 生成一个稳定的短号。 */
    val whaleId: String
        get() {
            val stored = prefs.getString("whaleId", "") ?: ""
            if (stored.isNotEmpty()) return stored
            val seed = (deviceId + "whale").hashCode().toLong() and 0x7FFFFFFF
            val value = (seed % 9000000 + 1000000).toString()
            prefs.edit().putString("whaleId", value).commit()
            return value
        }

    /** 气泡圆角（dp）。 */
    var bubbleRadius: Int?
        get() = prefs.getInt("bubbleRadius", 0).takeIf { it > 0 }
        set(value) = prefs.edit().putInt("bubbleRadius", value ?: 0).apply()

    /** 头像光环。 */
    var syncWithPc: Boolean
        get() = prefs.getBoolean("sync_with_pc", false)
        set(value) = prefs.edit().putBoolean("sync_with_pc", value).apply()

    /** 文字大小：0.9 小 / 1.0 标准 / 1.15 大 */
    var fontScale: Float
        get() = prefs.getFloat("font_scale", 1f)
        set(value) = prefs.edit().putFloat("font_scale", value).apply()

    /** 图片最大宽度（dp） */
    var imageMaxWidth: Int
        get() = prefs.getInt("image_max_width", 260)
        set(value) = prefs.edit().putInt("image_max_width", value).apply()

    /** 表情包大小（dp） */
    var stickerSize: Int
        get() = prefs.getInt("sticker_size", 96)
        set(value) = prefs.edit().putInt("sticker_size", value).apply()

    var avatarRing: Boolean
        get() = prefs.getBoolean("avatarRing", false)
        set(value) = prefs.edit().putBoolean("avatarRing", value).apply()

    var theme: String
        get() = prefs.getString("themeMode", "system") ?: "system"
        set(value) = prefs.edit().putString("themeMode", value).apply()

    /** 动效强度：auto 跟随系统 / full 全开 / reduced 减弱。 */
    var motionMode: String
        get() = prefs.getString("motionMode", "auto") ?: "auto"
        set(value) = prefs.edit().putString("motionMode", value).apply()

    // ---- 装扮（规范第 4 章）：本机选择，连上主机后同步过去 ----

    var decoFrame: String
        get() = prefs.getString("decoFrame", "") ?: ""
        set(value) = prefs.edit().putString("decoFrame", value).apply()

    var decoBubble: String
        get() = prefs.getString("decoBubble", "") ?: ""
        set(value) = prefs.edit().putString("decoBubble", value).apply()

    var decoBackground: String
        get() = prefs.getString("decoBackground", "") ?: ""
        set(value) = prefs.edit().putString("decoBackground", value).apply()

    var decoPendants: List<String>
        get() = (prefs.getString("decoPendants", "") ?: "").split(",").filter { it.isNotBlank() }
        set(value) = prefs.edit().putString("decoPendants", value.joinToString(",")).apply()

    var decoEnable: Boolean
        get() = prefs.getBoolean("decoEnable", true)
        set(value) = prefs.edit().putBoolean("decoEnable", value).apply()

    /** 用户动过装扮没有：动过才在重连时把本机选择推回主机。 */
    var decoTouched: Boolean
        get() = prefs.getBoolean("decoTouched", false)
        set(value) = prefs.edit().putBoolean("decoTouched", value).apply()

    /** 强调色，ARGB 整数。默认 B 站粉。 */
    var accentColor: Int
        get() = prefs.getInt("accent", 0xFFFB7299.toInt())
        set(value) = prefs.edit().putInt("accent", value).apply()

    /** 免打扰时段，HH:mm，空表示不启用。 */
    var quietFrom: String
        get() = prefs.getString("quietFrom", "") ?: ""
        set(value) = prefs.edit().putString("quietFrom", value).apply()

    var quietTo: String
        get() = prefs.getString("quietTo", "") ?: ""
        set(value) = prefs.edit().putString("quietTo", value).apply()

    /** 最近一次日历快照（JSON），离线时日历页仍可看；由 WhaleClient 读写。 */
    var calendarCache: String?
        get() = prefs.getString("calendarCache", null)
        set(value) = prefs.edit().putString("calendarCache", value).apply()

    /** 已排的本地提醒 requestCode 列表（逗号分隔），重新排程前先取消旧的。 */
    var calendarAlarmIds: String
        get() = prefs.getString("calendarAlarmIds", "") ?: ""
        set(value) = prefs.edit().putString("calendarAlarmIds", value).apply()

    var paired: Boolean
        get() = !deviceId.isNullOrEmpty() && !hostPublicKey.isNullOrEmpty() && host.isNotEmpty() &&
            tlsCertSha256Fingerprint?.matches(Regex("^[a-f0-9]{64}$")) == true
        set(value) {
            if (!value) {
                clearPairingMaterial()
            }
        }

    val mediaPort: Int get() = port + 1

    /**
     * Validate and migrate persisted keys at client startup, before a new QR writes fresh
     * host credentials. This closes the legacy plaintext identity migration window.
     */
    fun migrateLegacySecrets() {
        val identity = readSecret("identity")
        if (identity != null && Crypto.decodePrivateKeyOrNull(identity) == null) {
            clearPairingMaterial()
            writeSecret("identity", null)
        }
        val storedMaster = readSecret("masterKey")
        if (storedMaster != null) {
            val decoded = runCatching { Base64.decode(storedMaster) }.getOrNull()
            if (decoded == null || decoded.size != 64) clearPairingMaterial()
        }
    }

    /** 本机长期私钥，第一次用就生成。 */
    fun privateKey(): ByteArray {
        val hadStoredKey = prefs.contains("identity.enc") || prefs.contains("identity")
        val stored = readSecret("identity")
        val decoded = Crypto.decodePrivateKeyOrNull(stored)
        if (decoded != null) return decoded

        // If a persisted key became unreadable (for example after Keystore loss), the old
        // paired identity cannot be recovered. Clear pairing before creating a new identity.
        if (hadStoredKey) clearPairingMaterial()
        val created = Crypto.generatePrivateKey()
        writeSecret("identity", Base64.encode(created))
        return created
    }

    fun publicKey(): ByteArray = Crypto.publicKey(privateKey())

    fun publicKeyBase64(): String = Base64.encode(publicKey())

    fun saveMaster(master: ByteArray) {
        masterKey = Base64.encode(master)
    }

    fun master(): ByteArray? {
        val encoded = masterKey ?: return null
        val decoded = runCatching { Base64.decode(encoded) }.getOrNull()
        if (decoded == null || decoded.size != 64) {
            // A malformed/partial session key cannot decrypt welcome or any later frame.
            // Clear it durably so startup can require a fresh, authenticated pairing.
            masterKey = null
            return null
        }
        return decoded
    }

    fun clearPairing() {
        paired = false
    }

    companion object {
        private const val ANDROID_KEY_STORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "com.whalechat.whalechat.preferences.v1"
        private const val IV_BYTES = 12
        private const val GCM_TAG_BYTES = 16
        private val KEY_LOCK = Any()
    }
}
