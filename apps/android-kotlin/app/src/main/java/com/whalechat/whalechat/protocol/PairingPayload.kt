package com.whalechat.whalechat.protocol

import android.net.Uri

/** whale://pair?h=<ip>&p=<port>&t=<token>&k=<base64 公钥>&f=<TLS SHA-256>&n=<名字> */
data class PairingPayload(
    val host: String,
    val port: Int,
    val token: String,
    val publicKeyBase64: String,
    val tlsCertSha256Fingerprint: String,
    val name: String = "",
) {
    companion object {
        fun parse(raw: String): PairingPayload {
            val trimmed = raw.trim()
            val uri = try {
                Uri.parse(trimmed)
            } catch (error: Exception) {
                throw ProtocolException("不是鲸聊配对二维码")
            }
            if (uri.scheme != "whale") throw ProtocolException("不是鲸聊配对二维码")
            val host = uri.getQueryParameter("h")
            val port = uri.getQueryParameter("p")?.toIntOrNull()
            val token = uri.getQueryParameter("t")
            val key = uri.getQueryParameter("k")
            val fingerprints = uri.getQueryParameters("f")
            val fingerprint = fingerprints.singleOrNull()?.lowercase(java.util.Locale.ROOT)
            if (host.isNullOrEmpty() || port == null || port <= 0 || port > 65535) {
                throw ProtocolException("配对二维码缺少主机信息")
            }
            if (token.isNullOrEmpty() || key.isNullOrEmpty()) {
                throw ProtocolException("配对二维码缺少 token 或公钥")
            }
            if (fingerprint == null || !fingerprint.matches(Regex("^[a-f0-9]{64}$"))) {
                throw ProtocolException("配对二维码缺少或包含无效的 TLS 证书指纹，请重新扫码")
            }
            return PairingPayload(
                host = host,
                port = port,
                token = token,
                publicKeyBase64 = key,
                tlsCertSha256Fingerprint = fingerprint,
                name = uri.getQueryParameter("n") ?: "",
            )
        }
    }
}
