package com.whalechat.whalechat.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PairingPayloadTest {
    private val fingerprint = "ab".repeat(32)
    private val validQr = "whale://pair?h=192.168.1.20&p=47800&t=token&k=public-key&f=$fingerprint&n=Host"

    @Test
    fun parsesAndNormalizesTheQrTlsFingerprint() {
        val parsed = PairingPayload.parse(validQr)
        assertEquals(fingerprint, parsed.tlsCertSha256Fingerprint)
        assertEquals("Host", parsed.name)
    }

    @Test
    fun rejectsLegacyQrWithoutTlsFingerprint() {
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse("whale://pair?h=192.168.1.20&p=47800&t=token&k=public-key")
        }
    }

    @Test
    fun rejectsNonPairUrisAndAmbiguousRequiredParameters() {
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse(validQr.replace("whale://pair", "whale://other"))
        }
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse("$validQr&h=192.168.1.21")
        }
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse(validQr + "#unexpected")
        }
    }

    @Test
    fun rejectsMalformedOrDuplicateTlsFingerprints() {
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse(validQr.replace(fingerprint, "xyz"))
        }
        assertThrows(ProtocolException::class.java) {
            PairingPayload.parse("$validQr&f=$fingerprint")
        }
    }
}
