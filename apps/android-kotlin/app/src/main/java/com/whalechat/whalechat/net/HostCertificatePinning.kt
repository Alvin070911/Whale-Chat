package com.whalechat.whalechat.net

import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Trusts the QR-pinned self-signed certificate only for the paired LAN host.
 * Other HTTPS hosts continue through Android's normal system CA and hostname validation,
 * so the shared Coil image loader can safely render both private WhaleChat media and
 * ordinary public HTTPS artwork.
 */
internal object HostCertificatePinning {
    private const val SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1"
    private val fingerprintPattern = Regex("^[a-fA-F0-9]{64}$")

    fun isValidFingerprint(value: String?): Boolean =
        value != null && fingerprintPattern.matches(value)

    private fun hasFingerprint(certificate: X509Certificate, expectedFingerprint: String): Boolean {
        if (!isValidFingerprint(expectedFingerprint)) return false
        val expected = ByteArray(32) { index ->
            expectedFingerprint.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }
        val actual = MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
        return MessageDigest.isEqual(expected, actual)
    }

    fun verifyCertificate(certificate: X509Certificate, expectedFingerprint: String) {
        if (!isValidFingerprint(expectedFingerprint)) {
            throw CertificateException("主机 TLS 指纹格式无效")
        }
        try {
            certificate.checkValidity()
            if (certificate.subjectX500Principal != certificate.issuerX500Principal) {
                throw CertificateException("主机 TLS 证书不是自签名证书")
            }
            if (certificate.basicConstraints >= 0) {
                throw CertificateException("主机 TLS 证书不能作为 CA")
            }
            val extendedUsage = certificate.extendedKeyUsage
            if (extendedUsage == null || SERVER_AUTH_OID !in extendedUsage) {
                throw CertificateException("主机 TLS 证书未授权服务器身份")
            }
            val usage = certificate.keyUsage
            if (usage == null || usage.isEmpty() || !usage[0]) {
                throw CertificateException("主机 TLS 证书缺少 digitalSignature 用途")
            }
            certificate.verify(certificate.publicKey)
            if (!hasFingerprint(certificate, expectedFingerprint)) {
                throw CertificateException("主机 TLS 证书指纹不匹配")
            }
        } catch (error: CertificateException) {
            throw error
        } catch (error: Exception) {
            throw CertificateException("主机 TLS 证书校验失败", error)
        }
    }

    private fun platformTrustManager(): X509TrustManager {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        return factory.trustManagers.filterIsInstance<X509TrustManager>().singleOrNull()
            ?: throw IllegalStateException("Android platform X.509 trust manager is unavailable")
    }

    fun trustManager(expectedFingerprint: String): X509TrustManager {
        if (!isValidFingerprint(expectedFingerprint)) {
            throw IllegalArgumentException("主机 TLS 指纹无效")
        }
        val platform = platformTrustManager()
        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
                throw CertificateException("不接受未经请求的客户端证书")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull()
                    ?: throw CertificateException("服务器未提供 TLS 证书")
                if (hasFingerprint(leaf, expectedFingerprint)) {
                    if (chain.size != 1) throw CertificateException("主机 TLS 证书链长度无效")
                    verifyCertificate(leaf, expectedFingerprint)
                } else {
                    // Preserve Android's normal public-CA trust for non-WhaleChat HTTPS hosts.
                    // A wrong self-signed certificate still fails this platform validation.
                    platform.checkServerTrusted(chain, authType)
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = platform.acceptedIssuers
        }
    }

    fun hostnameVerifier(expectedFingerprint: String, pairedHost: String): HostnameVerifier =
        HostnameVerifier { hostname, session ->
            val certificate = runCatching {
                session.peerCertificates.firstOrNull() as? X509Certificate
            }.getOrNull() ?: return@HostnameVerifier false
            val isPinnedHostCertificate = runCatching {
                hasFingerprint(certificate, expectedFingerprint)
            }.getOrDefault(false)
            val expectedHost = pairedHost.trim().removePrefix("[").removeSuffix("]")
            val isPairedHost = hostname.equals(expectedHost, ignoreCase = true)
            if (isPairedHost) {
                // Never fall back to public CA trust for the paired host: that would
                // let a different publicly trusted certificate bypass the QR pin.
                isPinnedHostCertificate &&
                    runCatching { verifyCertificate(certificate, expectedFingerprint) }.isSuccess
            } else {
                // Do not let the pinned host certificate authenticate any other origin.
                !isPinnedHostCertificate &&
                    HttpsURLConnection.getDefaultHostnameVerifier().verify(hostname, session)
            }
        }
}
