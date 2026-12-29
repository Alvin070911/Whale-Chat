package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * 网页链接卡片（放在 text 消息 payload.segments 里，字段见 build/link-cards-contract.md）。
 * 图片/图标都是主机 media 存储里的 mediaId，客户端只走现有 /media，不直接请求外网。
 */
data class LinkCard(
    val url: String,
    val domain: String,
    val siteId: String? = null,
    val siteName: String = "",
    val kind: String = "web",
    val title: String = "",
    val description: String = "",
    val author: String = "",
    val duration: String = "",
    val stats: List<String> = emptyList(),
    val imageMediaId: String? = null,
    val avatarMediaId: String? = null,
    val faviconMediaId: String? = null,
) {
    companion object {
        private val KINDS = setOf("web", "video", "repo", "music", "social", "discord", "ai")

        /** 解析失败（url 不是 http(s)）返回 null；其余字段按契约缺失即空。 */
        fun fromJson(json: JsonObject): LinkCard? {
            val url = json.str("url")?.trim().orEmpty()
            if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) {
                return null
            }
            val domain = json.str("domain")?.trim().orEmpty().ifEmpty { hostOf(url) }
            val stats = (json["stats"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim() }
                ?.filter { it.isNotEmpty() }
                ?.take(8)
                ?: emptyList()
            return LinkCard(
                url = url,
                domain = domain,
                siteId = json.str("siteId")?.trim()?.lowercase()?.takeIf { it.isNotEmpty() },
                siteName = json.str("siteName")?.trim().orEmpty(),
                kind = json.str("kind")?.trim()?.lowercase()?.takeIf { it in KINDS } ?: "web",
                title = json.str("title")?.trim().orEmpty(),
                description = json.str("description")?.trim().orEmpty(),
                author = json.str("author")?.trim().orEmpty(),
                duration = json.str("duration")?.trim().orEmpty(),
                stats = stats,
                imageMediaId = json.str("imageMediaId")?.trim()?.takeIf { it.isNotEmpty() },
                avatarMediaId = json.str("avatarMediaId")?.trim()?.takeIf { it.isNotEmpty() },
                faviconMediaId = json.str("faviconMediaId")?.trim()?.takeIf { it.isNotEmpty() },
            )
        }
    }
}

/** text 消息里的有序分段：文字与链接卡片按原顺序排列。 */
sealed interface MessageSegment {
    data class Text(val text: String) : MessageSegment
    data class Link(val card: LinkCard) : MessageSegment
}

/**
 * 解析 payload["segments"]；只有至少一张合法链接卡片时才返回（否则返回 null，走旧文本渲染）。
 * 旧消息没有 segments；坏分段尽量跳过，不让一条消息整条消失。
 */
fun parseMessageSegments(payload: JsonObject): List<MessageSegment>? {
    val raw = payload["segments"] as? JsonArray ?: return null
    if (raw.isEmpty()) return null
    val segments = ArrayList<MessageSegment>(raw.size)
    for (element in raw) {
        val item = element as? JsonObject ?: continue
        when (item.str("type")) {
            "text" -> segments.add(MessageSegment.Text(item.str("text") ?: ""))
            "link" -> {
                val cardJson = item["card"] as? JsonObject ?: continue
                val card = LinkCard.fromJson(cardJson) ?: continue
                segments.add(MessageSegment.Link(card))
            }
        }
    }
    return if (segments.any { it is MessageSegment.Link }) segments else null
}

/**
 * 文字里一个可点击的链接（用于抓取失败后留在文字段里的 URL）。
 * start/end 是原文字符下标，raw 已去掉句尾标点。
 */
data class LinkTextRange(val start: Int, val end: Int, val raw: String) {
    /** 裸域名补 https://，和主机识别口径一致。 */
    val href: String
        get() = if (raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) {
            raw
        } else {
            "https://" + raw.trimStart('/')
        }
}

/**
 * 文本里是否可能含 URL：Android 发文本消息时用来放宽 ack 等待。
 * 故意比主机的识别稍宽（任意字母 TLD、含文件直链），宁可多等 35 秒，也不要主机还在下文件就判失败。
 */
fun textMayContainLink(text: String): Boolean = findLinkRanges(text).isNotEmpty()

/** 按出现顺序抽出文字里的链接范围；schema 与主机 link-url.ts 大致一致（http(s)、www.、裸域名）。 */
fun findLinkRanges(text: String): List<LinkTextRange> {
    if (text.isEmpty()) return emptyList()
    val result = ArrayList<LinkTextRange>()
    for (match in LINK_RE.findAll(text)) {
        val raw = trimLinkTail(match.value)
        if (raw.isEmpty()) continue
        val start = match.range.first
        val end = start + raw.length
        if (end <= text.length) result.add(LinkTextRange(start, end, raw))
    }
    return result
}

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

private fun hostOf(url: String): String = runCatching {
    java.net.URI(url).host?.lowercase()?.removePrefix("www.").orEmpty()
}.getOrDefault("")

private val LINK_RE = Regex(
    "(?:https?://|www\\.)[^\\s<>\"'`]+" +
        "|(?<![A-Za-z0-9@._/\\\\-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+[A-Za-z]{2,}(?::\\d{2,5})?(?:[/?#][^\\s<>\"'`]*)?",
    RegexOption.IGNORE_CASE,
)

private val TRAILING_PUNCT = Regex("[.,;:!?，。；：！？、…\"'“”‘’]+$")

/** 去掉误吞的句读/右括号，保留成对括号；和主机 trimUrlTail 同思路。 */
private fun trimLinkTail(input: String): String {
    var s = input
    repeat(20) {
        val before = s
        s = TRAILING_PUNCT.replace(s, "")
        if (s.endsWith(")") && s.count { it == ')' } > s.count { it == '(' }) s = s.dropLast(1)
        else if (s.endsWith("]") && s.count { it == ']' } > s.count { it == '[' }) s = s.dropLast(1)
        else if (s.endsWith("}") && s.count { it == '}' } > s.count { it == '{' }) s = s.dropLast(1)
        else if (s.isNotEmpty() && "）】》」』〉".contains(s.last())) s = s.dropLast(1)
        if (s == before) return s
    }
    return s
}
