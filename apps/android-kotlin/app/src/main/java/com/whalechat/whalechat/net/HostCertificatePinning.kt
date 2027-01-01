package com.whalechat.whalechat.net

import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.X509TrustManager

/** Strict trust for the exact self-signed host certificate carried by the pairing QR. */
internal object HostCertificatePinning {
    private const val SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1"
    private val fingerprintPattern = Regex("^[a-fA-F0-9]{64}$")

    fun isValidFingerprint(value: String?): Boolean =
        value != null && fingerprintPattern.matches(value)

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

            val expected = ByteArray(32) { index ->
                expectedFingerprint.substring(index * 2, index * 2 + 2).toInt(16).toByte()
            }
            val actual = MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
            if (!MessageDigest.isEqual(expected, actual)) {
                throw CertificateException("主机 TLS 证书指纹不匹配")
            }
        } catch (error: CertificateException) {
            throw error
        } catch (error: Exception) {
            throw CertificateException("主机 TLS 证书校验失败", error)
        }
    }

    fun trustManager(expectedFingerprint: String): X509TrustManager {
        if (!isValidFingerprint(expectedFingerprint)) {
            throw IllegalArgumentException("主机 TLS 指纹格式无效")
        }
        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
                throw CertificateException("不接受未经请求的客户端证书")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                if (chain.size != 1) throw CertificateException("主机 TLS 证书链长度无效")
                verifyCertificate(chain[0], expectedFingerprint)
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
    }

    fun hostnameVerifier(expectedFingerprint: String): HostnameVerifier =
        HostnameVerifier { _, session ->
            val certificate = runCatching {
                session.peerCertificates.singleOrNull() as? X509Certificate
            }.getOrNull() ?: return@HostnameVerifier false
            runCatching {
                verifyCertificate(certificate, expectedFingerprint)
                true
            }.getOrDefault(false)
        }
}
