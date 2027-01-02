package com.whalechat.whalechat.net

import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.lang.reflect.Proxy
import javax.net.ssl.SSLSession
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class HostCertificatePinningTest {
    private val fingerprint = "859ec68a6183f02b69f81f8e56f463503c70f218d3cdd34b6e0d68bc8b40818d"

    private fun certificate(resource: String = "/whalechat-host-test-cert.pem"): X509Certificate {
        val stream = javaClass.getResourceAsStream(resource)
            ?: error("TLS certificate fixture is missing")
        return stream.use {
            CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate
        }
    }

    @Test
    fun acceptsTheExactValidSelfSignedServerCertificate() {
        HostCertificatePinning.verifyCertificate(certificate(), fingerprint)
    }

    @Test
    fun rejectsAChangedCertificateFingerprint() {
        assertThrows(java.security.cert.CertificateException::class.java) {
            HostCertificatePinning.verifyCertificate(certificate(), "00".repeat(32))
        }
    }

    @Test
    fun rejectsMalformedFingerprintBeforeCertificateTrust() {
        assertThrows(java.security.cert.CertificateException::class.java) {
            HostCertificatePinning.verifyCertificate(certificate(), "not-a-fingerprint")
        }
    }

    @Test
    fun rejectsExpiredCertificateEvenWhenFingerprintMatches() {
        val expired = certificate("/whalechat-host-expired-test-cert.pem")
        val pin = MessageDigest.getInstance("SHA-256").digest(expired.encoded).joinToString("") {
            (it.toInt() and 0xff).toString(16).padStart(2, '0')
        }
        assertThrows(java.security.cert.CertificateExpiredException::class.java) {
            HostCertificatePinning.verifyCertificate(expired, pin)
        }
    }

    private fun session(certificate: X509Certificate): SSLSession =
        Proxy.newProxyInstance(
            SSLSession::class.java.classLoader,
            arrayOf(SSLSession::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPeerCertificates" -> arrayOf(certificate)
                else -> null
            }
        } as SSLSession

    @Test
    fun pinnedCertificateIsAcceptedOnlyForThePairedHost() {
        val verifier = HostCertificatePinning.hostnameVerifier(fingerprint, "192.168.1.20")
        val sslSession = session(certificate())
        assertTrue(verifier.verify("192.168.1.20", sslSession))
        assertFalse(verifier.verify("192.168.1.21", sslSession))
        assertFalse(verifier.verify("attacker.example", sslSession))
    }

    @Test
    fun aDifferentCertificateCannotUseThePairedHostOverride() {
        val verifier = HostCertificatePinning.hostnameVerifier(fingerprint, "192.168.1.20")
        val differentCertificateSession = session(certificate("/whalechat-host-expired-test-cert.pem"))
        assertFalse(verifier.verify("192.168.1.20", differentCertificateSession))
    }

    @Test
    fun trustManagerAcceptsOnlyTheExactPinnedLeafCertificate() {
        val trustManager = HostCertificatePinning.trustManager(fingerprint)
        trustManager.checkServerTrusted(arrayOf(certificate()), "EC")
    }

    @Test
    fun trustManagerRejectsAnUnexpectedCertificateChain() {
        val trustManager = HostCertificatePinning.trustManager(fingerprint)
        assertThrows(java.security.cert.CertificateException::class.java) {
            trustManager.checkServerTrusted(arrayOf(certificate(), certificate()), "EC")
        }
    }

    @Test
    fun trustManagerDoesNotTreatAnUnpinnedSelfSignedCertificateAsTrusted() {
        val trustManager = HostCertificatePinning.trustManager(fingerprint)
        assertThrows(java.security.cert.CertificateException::class.java) {
            trustManager.checkServerTrusted(
                arrayOf(certificate("/whalechat-host-expired-test-cert.pem")),
                "EC",
            )
        }
    }

    @Test
    fun aTrustedLookingHostNameStillRequiresTheExactQrCertificatePin() {
        val verifier = HostCertificatePinning.hostnameVerifier(fingerprint, "whalechat.local")
        val expiredButMatchingHostName = session(certificate("/whalechat-host-expired-test-cert.pem"))
        assertFalse(verifier.verify("whalechat.local", expiredButMatchingHostName))
    }
}
