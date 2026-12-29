package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** 一条消息当前展示用的译文（译文缓存 + WS translation 帧实时更新）。 */
data class TranslationInfo(
    val messageId: String,
    val chatId: String = "",
    /** ready / pending / error（removed 不保留） */
    val status: String = "ready",
    val lang: String = "",
    val text: String = "",
    val sourceLang: String = "",
    val error: String = "",
    val createdAt: Long = 0L,
) {
    val isReady: Boolean get() = status == "ready"
    val isPending: Boolean get() = status == "pending"
    val isError: Boolean get() = status == "error"
}

private fun JsonObject?.text(key: String): String = (this?.get(key) as? JsonPrimitive)?.contentOrNull ?: ""

/** GET /translations 返回的记录（只含当前有效且已完成的译文）。 */
fun parseTranslationRecord(json: JsonObject): TranslationInfo? {
    val messageId = json.text("messageId").takeIf { it.isNotBlank() } ?: return null
    val text = json.text("text")
    if (text.isBlank()) return null
    return TranslationInfo(
        messageId = messageId,
        chatId = json.text("chatId"),
        status = "ready",
        lang = json.text("lang"),
        text = text,
        sourceLang = json.text("sourceLang"),
        createdAt = json.text("createdAt").toLongOrNull() ?: 0L,
    )
}

fun parseTranslationsPayload(json: JsonObject): List<TranslationInfo> =
    (json["translations"] as? JsonArray)
        ?.mapNotNull { parseTranslationRecord(it as? JsonObject ?: return@mapNotNull null) }
        ?: emptyList()

/** WS `translation` 帧：body 字段平铺 {chatId,messageId,status,lang?,text?,sourceLang?,error?,createdAt?}。 */
fun parseTranslationFrame(frame: Frame): TranslationInfo? {
    val messageId = frame.str("messageId")?.takeIf { it.isNotBlank() } ?: return null
    val status = frame.str("status")?.takeIf { it in setOf("pending", "ready", "error", "removed") } ?: return null
    return TranslationInfo(
        messageId = messageId,
        chatId = frame.str("chatId") ?: "",
        status = status,
        lang = frame.str("lang") ?: "",
        text = frame.str("text") ?: "",
        sourceLang = frame.str("sourceLang") ?: "",
        error = frame.str("error") ?: "",
        createdAt = frame.long("createdAt") ?: 0L,
    )
}

/** 把一帧 / 一条记录合并进当前译文表（key = messageId）；removed 直接删掉。 */
fun applyTranslationUpdate(
    current: Map<String, TranslationInfo>,
    incoming: TranslationInfo,
): Map<String, TranslationInfo> {
    if (incoming.status == "removed") return current - incoming.messageId
    val previous = current[incoming.messageId]
    val merged = when (incoming.status) {
        "ready" -> incoming.copy(
            lang = incoming.lang.ifBlank { previous?.lang ?: "" },
            text = incoming.text,
            status = "ready",
        )
        "pending" -> incoming.copy(
            lang = incoming.lang.ifBlank { previous?.lang ?: "" },
            text = "",
            status = "pending",
        )
        "error" -> incoming.copy(
            lang = incoming.lang.ifBlank { previous?.lang ?: "" },
            text = "",
            status = "error",
        )
        else -> return current
    }
    return current + (incoming.messageId to merged)
}

/**
 * 拉取 GET /translations 后的合并：
 * - chatId == null：全量刷新（保留还没完成的 pending，等 WS 帧收尾）；
 * - chatId != null：只替换该会话的已完成译文；keepPending=false 时连 pending 一起丢（语言变了）。
 */
fun mergeFetchedTranslations(
    current: Map<String, TranslationInfo>,
    chatId: String?,
    fetched: List<TranslationInfo>,
    keepPending: Boolean = true,
): Map<String, TranslationInfo> {
    if (chatId == null) {
        val next = if (keepPending) current.filterValues { it.status == "pending" }.toMutableMap() else mutableMapOf()
        fetched.forEach { next[it.messageId] = it }
        return next
    }
    val next = current.filterValues { info ->
        if (info.chatId != chatId) true else keepPending && info.status == "pending"
    }.toMutableMap()
    fetched.forEach { if (it.chatId.isBlank() || it.chatId == chatId) next[it.messageId] = it }
    return next
}

/** 删除消息 / 删会话时清掉对应译文。 */
fun removeTranslations(current: Map<String, TranslationInfo>, messageIds: Collection<String>): Map<String, TranslationInfo> {
    if (messageIds.isEmpty()) return current
    val drop = messageIds.toSet()
    return current.filterKeys { it !in drop }
}

fun removeTranslationsForChat(current: Map<String, TranslationInfo>, chatId: String): Map<String, TranslationInfo> =
    current.filterValues { it.chatId != chatId }
