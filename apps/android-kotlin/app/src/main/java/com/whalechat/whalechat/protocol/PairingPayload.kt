package com.whalechat.whalechat.protocol

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Locale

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
        private val fingerprintPattern = Regex("^[a-f0-9]{64}$")

        fun parse(raw: String): PairingPayload {
            val uri = try {
                URI(raw.trim())
            } catch (error: Exception) {
                throw ProtocolException("不是鲸聊配对二维码")
            }
            if (uri.scheme != "whale" || uri.rawAuthority != "pair" ||
                !uri.rawPath.isNullOrEmpty() || uri.rawFragment != null
            ) {
                throw ProtocolException("不是鲸聊配对二维码")
            }

            val parameters = try {
                parseQuery(uri.rawQuery.orEmpty())
            } catch (error: IllegalArgumentException) {
                throw ProtocolException("配对二维码包含无效的 URL 编码")
            }
            fun single(name: String): String? = parameters[name]?.singleOrNull()

            val host = single("h")
            val portText = single("p")
            val port = portText?.takeIf { it.matches(Regex("^[1-9][0-9]{0,4}$")) }?.toIntOrNull()
            val token = single("t")
            val key = single("k")
            val fingerprint = single("f")?.lowercase(Locale.ROOT)

            if (host.isNullOrEmpty() || !isCanonicalIpv4(host) || port == null || port <= 0 || port > 65535) {
                throw ProtocolException("配对二维码缺少主机信息或主机地址不是规范 IPv4 地址")
            }
            if (token.isNullOrEmpty() || key.isNullOrEmpty()) {
                throw ProtocolException("配对二维码缺少 token 或公钥")
            }
            if (fingerprint == null || !fingerprintPattern.matches(fingerprint)) {
                throw ProtocolException("配对二维码缺少或包含无效的 TLS 证书指纹，请重新扫码")
            }
            return PairingPayload(
                host = host,
                port = port,
                token = token,
                publicKeyBase64 = key,
                tlsCertSha256Fingerprint = fingerprint,
                name = single("n") ?: "",
            )
        }

        private fun isCanonicalIpv4(host: String): Boolean {
            val octets = host.split(".")
            if (octets.size != 4) return false
            return octets.all { octet ->
                octet.isNotEmpty() &&
                    octet.length <= 3 &&
                    (octet == "0" || !octet.startsWith("0")) &&
                    octet.all { it in '0'..'9' } &&
                    octet.toIntOrNull()?.let { it in 0..255 } == true
            }
        }

        private fun parseQuery(rawQuery: String): Map<String, List<String>> {
            val result = linkedMapOf<String, MutableList<String>>()
            if (rawQuery.isEmpty()) return result
            for (component in rawQuery.split('&')) {
                if (component.isEmpty()) continue
                val separator = component.indexOf('=')
                val rawName = if (separator >= 0) component.substring(0, separator) else component
                val rawValue = if (separator >= 0) component.substring(separator + 1) else ""
                val name = URLDecoder.decode(rawName, StandardCharsets.UTF_8.name())
                val value = URLDecoder.decode(rawValue, StandardCharsets.UTF_8.name())
                result.getOrPut(name) { mutableListOf() }.add(value)
            }
            return result
        }
    }
}
