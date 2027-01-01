package com.whalechat.whalechat.net

import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import org.junit.Assert.assertThrows
import org.junit.Test

class HostCertificatePinningTest {
    private val fingerprint = "859ec68a6183f02b69f81f8e56f463503c70f218d3cdd34b6e0d68bc8b40818d"

    private fun certificate(): X509Certificate {
        val stream = javaClass.getResourceAsStream("/whalechat-host-test-cert.pem")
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
}
