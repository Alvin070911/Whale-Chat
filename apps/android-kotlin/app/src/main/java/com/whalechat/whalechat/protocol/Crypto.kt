package com.whalechat.whalechat.protocol

import java.math.BigInteger
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 协议用到的全部密码学：X25519（RFC 7748）、HKDF-SHA256、AES-256-GCM。
 * 纯 JVM 实现，结果与 Dart / TypeScript 端逐字节一致。
 */
object Crypto {
    private val P: BigInteger = BigInteger.valueOf(2).pow(255).subtract(BigInteger.valueOf(19))
    private val A24: BigInteger = BigInteger.valueOf(121665)
    private val ZERO: BigInteger = BigInteger.ZERO
    private val ONE: BigInteger = BigInteger.ONE
    private val BASE_U: BigInteger = BigInteger.valueOf(9)
    private val random = SecureRandom()

    const val SESSION_INFO = "whalechat/session/v1"

    fun randomBytes(size: Int): ByteArray = ByteArray(size).also { random.nextBytes(it) }

    // ---------------- X25519 ----------------

    fun generatePrivateKey(): ByteArray = randomBytes(32)

    /** Decode a stored X25519 private key only when it is a valid 32-byte key. */
    fun decodePrivateKeyOrNull(encoded: String?): ByteArray? {
        if (encoded.isNullOrBlank()) return null
        val decoded = runCatching { Base64.decode(encoded) }.getOrNull() ?: return null
        return decoded.takeIf { it.size == 32 }
    }

    /**
     * Compare the host public key embedded in the pairing QR code with the key
     * returned by pair.ok. Decode and compare fixed-size key bytes in constant time.
     */
    fun publicKeysMatch(expectedBase64: String?, actualBase64: String): Boolean {
        if (expectedBase64.isNullOrBlank() || actualBase64.isBlank()) return false
        val expected = runCatching { Base64.decode(expectedBase64) }.getOrNull() ?: return false
        val actual = runCatching { Base64.decode(actualBase64) }.getOrNull() ?: return false
        if (expected.size != 32 || actual.size != 32) return false
        return MessageDigest.isEqual(expected, actual)
    }

    fun publicKey(privateKey: ByteArray): ByteArray {
        require(privateKey.size == 32) { "X25519 私钥应为 32 字节" }
        return scalarMult(clamp(privateKey), BASE_U)
    }

    fun sharedSecret(privateKey: ByteArray, peerPublicKey: ByteArray): ByteArray {
        require(privateKey.size == 32) { "X25519 私钥应为 32 字节" }
        require(peerPublicKey.size == 32) { "X25519 公钥应为 32 字节" }
        return scalarMult(clamp(privateKey), decodeU(peerPublicKey))
    }

    /** 主机 + 手机：X25519 → HKDF-SHA256 → 64 字节会话密钥。 */
    fun deriveSessionSecret(privateKey: ByteArray, peerPublicKey: ByteArray): ByteArray {
        val shared = sharedSecret(privateKey, peerPublicKey)
        return hkdfSha256(shared, ByteArray(0), SESSION_INFO.toByteArray(Charsets.UTF_8), 64)
    }

    private fun clamp(key: ByteArray): ByteArray {
        val out = key.copyOf()
        out[0] = (out[0].toInt() and 248).toByte()
        out[31] = (out[31].toInt() and 127).toByte()
        out[31] = (out[31].toInt() or 64).toByte()
        return out
    }

    private fun decodeU(bytes: ByteArray): BigInteger {
        val copy = bytes.copyOf()
        copy[31] = (copy[31].toInt() and 0x7f).toByte()
        return BigInteger(1, copy.reversedArray()).mod(P)
    }

    private fun encodeU(value: BigInteger): ByteArray {
        val bytes = value.mod(P).toByteArray()
        val out = ByteArray(32)
        for (index in 0 until 32) {
            val source = bytes.size - 1 - index
            out[index] = if (source >= 0) bytes[source] else 0
        }
        return out
    }

    private fun scalarMult(scalar: ByteArray, u: BigInteger): ByteArray {
        var x1 = u
        var x2 = ONE
        var z2 = ZERO
        var x3 = u
        var z3 = ONE
        var swap = 0
        for (t in 254 downTo 0) {
            val bit = (scalar[t shr 3].toInt() and 0xff) shr (t and 7) and 1
            swap = swap xor bit
            if (swap == 1) {
                val tx = x2; x2 = x3; x3 = tx
                val tz = z2; z2 = z3; z3 = tz
            }
            swap = bit

            val a = x2.add(z2).mod(P)
            val aa = a.multiply(a).mod(P)
            val b = x2.subtract(z2).mod(P)
            val bb = b.multiply(b).mod(P)
            val e = aa.subtract(bb).mod(P)
            val c = x3.add(z3).mod(P)
            val d = x3.subtract(z3).mod(P)
            val da = d.multiply(a).mod(P)
            val cb = c.multiply(b).mod(P)
            x3 = da.add(cb).mod(P).let { it.multiply(it).mod(P) }
            z3 = x1.multiply(da.subtract(cb).mod(P).let { it.multiply(it).mod(P) }).mod(P)
            x2 = aa.multiply(bb).mod(P)
            z2 = e.multiply(aa.add(A24.multiply(e).mod(P)).mod(P)).mod(P)
        }
        if (swap == 1) {
            val tx = x2; x2 = x3; x3 = tx
            val tz = z2; z2 = z3; z3 = tz
        }
        val inverse = z2.modInverse(P)
        return encodeU(x2.multiply(inverse))
    }

    // ---------------- HKDF ----------------

    fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(if (salt.isEmpty()) ByteArray(32) else salt, "HmacSHA256"))
        val prk = mac.doFinal(ikm)
        var previous = ByteArray(0)
        val out = ByteArray(length)
        var offset = 0
        var counter = 1
        while (offset < length) {
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            mac.update(previous)
            mac.update(info)
            mac.update(counter.toByte())
            previous = mac.doFinal()
            val chunk = minOf(previous.size, length - offset)
            System.arraycopy(previous, 0, out, offset, chunk)
            offset += chunk
            counter += 1
        }
        return out
    }

    private const val SESSION_WRAP_INFO = "whalechat/session-wrap/v2"
    private const val MEDIA_TOKEN_INFO = "whalechat/media/v1"

    /** Prove possession of the paired-device secret before the host accepts a reconnect. */
    fun createClientHelloProof(masterKey: ByteArray, deviceId: String, clientNonce: ByteArray): ByteArray {
        if (masterKey.size != 64 || deviceId.isBlank() || clientNonce.size != 32) {
            throw ProtocolException("客户端身份验证参数无效")
        }
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(masterKey, "HmacSHA256"))
        mac.update("whalechat/client-hello/v2\u0000".toByteArray(Charsets.UTF_8))
        mac.update(deviceId.toByteArray(Charsets.UTF_8))
        mac.update(0.toByte())
        mac.update(clientNonce)
        return mac.doFinal()
    }

    /** A distinct credential for the HTTP media API; never expose the WS master key as Bearer. */
    fun deriveMediaToken(masterKey: ByteArray): ByteArray {
        if (masterKey.size != 64) throw ProtocolException("会话密钥应为 64 字节")
        return hkdfSha256(masterKey, ByteArray(0), MEDIA_TOKEN_INFO.toByteArray(Charsets.UTF_8), 32)
    }

    /**
     * Unwrap the fresh per-connection channel key. The client nonce is authenticated
     * as GCM AAD so a captured response cannot be replayed into a later connection.
     */
    fun unwrapSessionSecret(
        masterKey: ByteArray,
        clientNonce: ByteArray,
        nonce: ByteArray,
        ciphertext: ByteArray,
        tag: ByteArray,
    ): ByteArray {
        if (masterKey.size != 64 || clientNonce.size != 32 || nonce.size != 12 ||
            ciphertext.size != 64 || tag.size != 16
        ) throw ProtocolException("会话握手参数长度无效")
        val wrappingKey = hkdfSha256(
            masterKey, ByteArray(0), SESSION_WRAP_INFO.toByteArray(Charsets.UTF_8), 32,
        )
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(wrappingKey, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(clientNonce)
            cipher.doFinal(ciphertext + tag)
        } catch (_: Exception) {
            throw ProtocolException("会话握手验证失败")
        }
    }

    // ---------------- AES-256-GCM ----------------

    fun gcmEncrypt(
        key: ByteArray,
        nonce: ByteArray,
        plaintext: ByteArray,
        aad: ByteArray = ByteArray(0),
    ): Pair<ByteArray, ByteArray> {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        val out = cipher.doFinal(plaintext)
        val body = out.copyOfRange(0, out.size - 16)
        val tag = out.copyOfRange(out.size - 16, out.size)
        return body to tag
    }

    fun gcmDecrypt(key: ByteArray, nonce: ByteArray, ciphertext: ByteArray, tag: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(ByteArray(0))
        return cipher.doFinal(ciphertext + tag)
    }

    fun nonce(counter: Long): ByteArray {
        val nonce = ByteArray(12)
        for (index in 0 until 8) {
            nonce[11 - index] = ((counter ushr (8 * index)) and 0xff).toByte()
        }
        return nonce
    }
}
