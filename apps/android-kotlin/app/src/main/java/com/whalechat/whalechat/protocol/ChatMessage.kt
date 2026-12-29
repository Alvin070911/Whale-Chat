package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

data class ChatMessage(
    val id: String,
    val chatId: String,
    val sender: String,
    val ts: Long,
    val seq: Long,
    val type: String,
    val payload: JsonObject,
    val status: String = "sent",
    val replyTo: String? = null,
    val reasoning: String? = null,
    /** 真正发这条的那台设备（pc / deviceId / dsh），装扮按它归因 */
    val senderId: String? = null,
    /** 编辑过的话是最后一次编辑时间 */
    val editedAt: Long? = null,
) {
    fun text(): String = payload["text"]?.jsonPrimitive?.contentOrNull ?: ""
    fun mediaId(): String? = payload["mediaId"]?.jsonPrimitive?.contentOrNull
    fun fileName(): String = payload["name"]?.jsonPrimitive?.contentOrNull ?: "文件"
    fun size(): Long = payload["size"]?.jsonPrimitive?.long ?: 0L
    fun durationMs(): Long = payload["durationMs"]?.jsonPrimitive?.long ?: 0L
    fun mimeType(): String = payload["mimeType"]?.jsonPrimitive?.contentOrNull ?: "application/octet-stream"

    /** 链接卡片分段（text payload.segments）；只有至少一张合法卡片才返回，否则走旧文本渲染。 */
    fun segments(): List<MessageSegment>? = parseMessageSegments(payload)

    fun toJson(): JsonObject = buildJsonObject {
        put("id", JsonPrimitive(id))
        put("chatId", JsonPrimitive(chatId))
        put("sender", JsonPrimitive(sender))
        put("ts", JsonPrimitive(ts))
        put("seq", JsonPrimitive(seq))
        if (replyTo != null) put("replyTo", JsonPrimitive(replyTo))
        put("status", JsonPrimitive(status))
        if (!reasoning.isNullOrEmpty()) put("reasoning", JsonPrimitive(reasoning))
        if (!senderId.isNullOrEmpty()) put("senderId", JsonPrimitive(senderId))
        if (editedAt != null) put("editedAt", JsonPrimitive(editedAt))
        put("type", JsonPrimitive(type))
        put("payload", payload)
    }

    companion object {
        fun fromJson(json: JsonObject): ChatMessage {
            val type = json["type"]?.jsonPrimitive?.contentOrNull ?: "text"
            return ChatMessage(
                id = json["id"]?.jsonPrimitive?.contentOrNull ?: throw ProtocolException("消息缺少 id"),
                chatId = json["chatId"]?.jsonPrimitive?.contentOrNull ?: "chat",
                sender = json["sender"]?.jsonPrimitive?.contentOrNull ?: "mobile",
                ts = json["ts"]?.jsonPrimitive?.long ?: 0L,
                seq = json["seq"]?.jsonPrimitive?.long ?: 0L,
                type = type,
                payload = json["payload"] as? JsonObject ?: JsonObject(emptyMap()),
                status = json["status"]?.jsonPrimitive?.contentOrNull ?: "sent",
                replyTo = json["replyTo"]?.jsonPrimitive?.contentOrNull,
                reasoning = json["reasoning"]?.jsonPrimitive?.contentOrNull,
                senderId = json["senderId"]?.jsonPrimitive?.contentOrNull,
                editedAt = json["editedAt"]?.jsonPrimitive?.long,
            )
        }

        fun text(chatId: String, body: String, sender: String = "mobile"): ChatMessage = ChatMessage(
            id = "m_" + System.currentTimeMillis().toString(36) + "_" + randomToken(4),
            chatId = chatId,
            sender = sender,
            ts = System.currentTimeMillis(),
            seq = 0L,
            type = "text",
            payload = buildJsonObject { put("text", JsonPrimitive(body)) },
            status = "sending",
        )

        fun media(
            chatId: String,
            type: String,
            mediaId: String,
            name: String,
            size: Long,
            mimeType: String,
            durationMs: Long = 0L,
            width: Int = 0,
            height: Int = 0,
        ): ChatMessage = ChatMessage(
            id = "m_" + System.currentTimeMillis().toString(36) + "_" + randomToken(4),
            chatId = chatId,
            sender = "mobile",
            ts = System.currentTimeMillis(),
            seq = 0L,
            type = type,
            payload = buildJsonObject {
                put("mediaId", JsonPrimitive(mediaId))
                when (type) {
                    "image" -> {
                        if (width > 0) put("width", JsonPrimitive(width))
                        if (height > 0) put("height", JsonPrimitive(height))
                        put("size", JsonPrimitive(size))
                        put("mimeType", JsonPrimitive(mimeType))
                    }
                    "video" -> {
                        put("durationMs", JsonPrimitive(durationMs))
                        put("size", JsonPrimitive(size))
                        put("mimeType", JsonPrimitive(mimeType))
                    }
                    "voice" -> {
                        put("durationMs", JsonPrimitive(durationMs))
                        put("size", JsonPrimitive(size))
                        put("mimeType", JsonPrimitive(mimeType))
                    }
                    else -> {
                        put("name", JsonPrimitive(name))
                        put("size", JsonPrimitive(size))
                        put("mimeType", JsonPrimitive(mimeType))
                    }
                }
            },
            status = "sending",
        )
    }
}

data class ConversationInfo(
    val id: String,
    val title: String,
    val kind: String,
    val role: String = "",
    val updatedAt: Long = 0L,
    /** 群公告，只有群聊有 */
    val announce: String = "",
    val members: List<String> = emptyList(),
    /** 本对话人格 Markdown（完整替换全局人格；空 = 跟随全局人格） */
    val persona: String = "",
    /** 对方使用语言代码：zh/ja/en/ko/fr/de/es/ru；缺省/空 = 中文 */
    val language: String = "",
    /** 关系标签：显示在名字右侧、AI 蓝牌左侧；空 = 不显示 */
    val relationship: String = "",
    /** 本对话对方头像 mediaId（空 = 沿用全局大肥鱼头像） */
    val avatarMediaId: String = "",
    /** 自动翻译开关；缺省视为 true，仅非中文 AI 对话生效 */
    val autoTranslate: Boolean = true,
) {
    companion object {
        fun fromJson(json: JsonObject): ConversationInfo = ConversationInfo(
            id = json["id"]?.jsonPrimitive?.contentOrNull ?: "",
            title = json["title"]?.jsonPrimitive?.contentOrNull ?: "会话",
            kind = json["kind"]?.jsonPrimitive?.contentOrNull ?: "chat",
            role = json["role"]?.jsonPrimitive?.contentOrNull ?: "",
            updatedAt = json["updatedAt"]?.jsonPrimitive?.long ?: 0L,
            announce = json["announce"]?.jsonPrimitive?.contentOrNull ?: "",
            members = (json["members"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull } ?: emptyList(),
            persona = json["persona"]?.jsonPrimitive?.contentOrNull ?: "",
            language = json["language"]?.jsonPrimitive?.contentOrNull ?: "",
            relationship = json["relationship"]?.jsonPrimitive?.contentOrNull ?: "",
            avatarMediaId = json["avatarMediaId"]?.jsonPrimitive?.contentOrNull ?: "",
            // 缺省 / null / 非布尔一律按 true（旧会话自动翻译默认开）
            autoTranslate = json["autoTranslate"]?.jsonPrimitive?.contentOrNull?.toBooleanStrictOrNull() ?: true,
        )
    }
}
