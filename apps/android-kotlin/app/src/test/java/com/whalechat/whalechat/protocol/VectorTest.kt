package com.whalechat.whalechat.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VectorTest {
    private fun bytes(value: String): ByteArray = Base64.decode(value)

    @Test
    fun publicKeyMatchesDart() {
        val hostPrivate = bytes("AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=")
        val phonePrivate = bytes("//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=")
        assertEquals("B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw=", Base64.encode(Crypto.publicKey(hostPrivate)))
        assertEquals("Pry2khSTRNxU5YFgz5C+2e6h3RToHI6R3lV699ev2RU=", Base64.encode(Crypto.publicKey(phonePrivate)))
    }

    @Test
    fun storedPrivateKeyMustBeExactly32Bytes() {
        val valid = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
        assertEquals(valid, Base64.encode(Crypto.decodePrivateKeyOrNull(valid)!!))
        assertTrue(Crypto.decodePrivateKeyOrNull("not-base64") == null)
        assertTrue(Crypto.decodePrivateKeyOrNull(Base64.encode(ByteArray(31))) == null)
        assertTrue(Crypto.decodePrivateKeyOrNull(null) == null)
    }

    @Test
    fun pairingHostKeyMustMatchQrPinnedKey() {
        val pinned = "B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw="
        assertTrue(Crypto.publicKeysMatch(pinned, pinned))
        assertTrue(!Crypto.publicKeysMatch(pinned, "Pry2khSTRNxU5YFgz5C+2e6h3RToHI6R3lV699ev2RU="))
        assertTrue(!Crypto.publicKeysMatch(pinned, "not-base64"))
        assertTrue(!Crypto.publicKeysMatch(pinned, Base64.encode(ByteArray(31))))
        assertTrue(!Crypto.publicKeysMatch(null, pinned))
    }

    @Test
    fun sessionSecretMatchesDart() {
        val hostPrivate = bytes("AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=")
        val phonePublic = bytes("Pry2khSTRNxU5YFgz5C+2e6h3RToHI6R3lV699ev2RU=")
        assertEquals(
            "/djwlBWHMcZBE59N+yq9aLCE5oOkpnggULNSQVmctU6hbCFy8MCJnxyJCrLHJuCjnfMvwkYPwT7Fv5fzx5p27A==",
            Base64.encode(Crypto.deriveSessionSecret(hostPrivate, phonePublic)),
        )
    }

    @Test
    fun sealedFrameIsByteIdentical() {
        val master = bytes("/djwlBWHMcZBE59N+yq9aLCE5oOkpnggULNSQVmctU6hbCFy8MCJnxyJCrLHJuCjnfMvwkYPwT7Fv5fzx5p27A==")
        val channel = SecureChannel(master, hostSide = true)
        val sealed = channel.seal("{\"v\":1,\"type\":\"ping\",\"body\":{}}")
        assertEquals("0", sealed["c"].toString())
        assertEquals("\"qGpZ/pmTSuaM6DF4NsE/kmdWTfddDrJ7XQUJzpz9PQ==\"", sealed["e"].toString())
        assertEquals("\"OJaEYZOhB1Qk0TLijyYvJQ==\"", sealed["m"].toString())
    }

    @Test
    fun canOpenDartSealedFrame() {
        val master = bytes("/djwlBWHMcZBE59N+yq9aLCE5oOkpnggULNSQVmctU6hbCFy8MCJnxyJCrLHJuCjnfMvwkYPwT7Fv5fzx5p27A==")
        val envelope = Wire.json.parseToJsonElement(
            "{\"c\":0,\"e\":\"qGpZ/pmTSuaM6DF4NsE/kmdWTfddDrJ7XQUJzpz9PQ==\",\"m\":\"OJaEYZOhB1Qk0TLijyYvJQ==\"}",
        ) as kotlinx.serialization.json.JsonObject
        val channel = SecureChannel(master, hostSide = false)
        assertEquals("{\"v\":1,\"type\":\"ping\",\"body\":{}}", channel.open(envelope))
    }

    @Test
    fun largeFrameCountersAreReadAsLong() {
        val master = bytes("/djwlBWHMcZBE59N+yq9aLCE5oOkpnggULNSQVmctU6hbCFy8MCJnxyJCrLHJuCjnfMvwkYPwT7Fv5fzx5p27A==")
        val counter = 2_147_483_648L
        val clear = "{\"v\":1,\"type\":\"ping\",\"body\":{}}"
        val (body, tag) = Crypto.gcmEncrypt(
            master.copyOfRange(0, 32),
            Crypto.nonce(counter),
            clear.toByteArray(Charsets.UTF_8),
        )
        val envelope = Wire.json.parseToJsonElement(
            "{\"c\":${counter},\"e\":\"${Base64.encode(body)}\",\"m\":\"${Base64.encode(tag)}\"}",
        ) as kotlinx.serialization.json.JsonObject
        val channel = SecureChannel(master, hostSide = false)
        assertEquals(clear, channel.open(envelope))
    }

    @Test
    fun replayIsRejected() {
        val master = bytes("/djwlBWHMcZBE59N+yq9aLCE5oOkpnggULNSQVmctU6hbCFy8MCJnxyJCrLHJuCjnfMvwkYPwT7Fv5fzx5p27A==")
        val envelope = Wire.json.parseToJsonElement(
            "{\"c\":0,\"e\":\"qGpZ/pmTSuaM6DF4NsE/kmdWTfddDrJ7XQUJzpz9PQ==\",\"m\":\"OJaEYZOhB1Qk0TLijyYvJQ==\"}",
        ) as kotlinx.serialization.json.JsonObject
        val channel = SecureChannel(master, hostSide = false)
        channel.open(envelope)
        var failed = false
        try {
            channel.open(envelope)
        } catch (error: ProtocolException) {
            failed = true
        }
        assertTrue(failed)
    }

    @Test
    fun wrappedSessionSecretMatchesSharedProtocolVector() {
        val master = bytes("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==")
        val clientNonce = bytes("ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=")
        val session = bytes("QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl9gYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXp7fH1+fw==")
        val unwrapped = Crypto.unwrapSessionSecret(
            master,
            clientNonce,
            bytes("AAECAwQFBgcICQoL"),
            bytes("/E0KwRgEZGxZhVPZwD4x3hFEqFoTKPWpBcC1M95vtIB+0gvY+xMe3CrdMno7OwxJeplYHNPLKlDiiS7/1YAHng=="),
            bytes("0tpyqgz3p4JHPcDy99kWOw=="),
        )
        assertEquals(Base64.encode(session), Base64.encode(unwrapped))
        var rejected = false
        try {
            Crypto.unwrapSessionSecret(master, ByteArray(32), bytes("AAECAwQFBgcICQoL"),
                bytes("/E0KwRgEZGxZhVPZwD4x3hFEqFoTKPWpBcC1M95vtIB+0gvY+xMe3CrdMno7OwxJeplYHNPLKlDiiS7/1YAHng=="),
                bytes("0tpyqgz3p4JHPcDy99kWOw=="))
        } catch (_: ProtocolException) {
            rejected = true
        }
        assertTrue(rejected)
    }

    @Test
    fun clientHelloProofMatchesSharedProtocolVector() {
        val master = bytes("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==")
        val clientNonce = bytes("ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=")
        assertEquals(
            "DfmzJI4wf5OG99/2OYN9adSyxJ4NRQwzlS/Eb9KjAvI=",
            Base64.encode(Crypto.createClientHelloProof(master, "device-test", clientNonce)),
        )
    }

    @Test
    fun mediaTokenMatchesDomainSeparatedVector() {
        val master = bytes("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==")
        assertEquals("NNASLfLD8WKaqBt3+62f2yvQxMdIM8MyO1m1rbWsf0E=", Base64.encode(Crypto.deriveMediaToken(master)))
    }

    @Test
    fun messageRoundTrip() {
        val raw = """
            {"id":"m-vector","chatId":"ai:default","sender":"mobile","ts":1763000000000,"seq":42,
             "replyTo":"m-1","status":"delivered","reasoning":"先想想","type":"text",
             "payload":{"text":"今天的鱼有点咸"}}
        """.trimIndent()
        val message = ChatMessage.fromJson(Wire.json.parseToJsonElement(raw) as kotlinx.serialization.json.JsonObject)
        assertEquals("今天的鱼有点咸", message.text())
        assertEquals(42L, message.seq)
        assertEquals("先想想", message.reasoning)
        assertEquals(message.id, ChatMessage.fromJson(message.toJson()).id)
    }
}
