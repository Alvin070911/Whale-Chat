package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

const val PROTOCOL_VERSION = 1

/** 一帧：type + 可选 id + body。 */
data class Frame(val type: String, val id: String?, val body: JsonObject) {
    fun str(key: String): String? = body[key]?.jsonPrimitive?.contentOrNull
    fun long(key: String): Long? = body[key]?.jsonPrimitive?.long
    fun int(key: String): Int? = body[key]?.jsonPrimitive?.int
    fun bool(key: String): Boolean? = body[key]?.jsonPrimitive?.contentOrNull?.toBooleanStrictOrNull()
    fun obj(key: String): JsonObject? = body[key] as? JsonObject
    fun array(key: String): List<JsonObject>? =
        (body[key] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it as? JsonObject }
}

/** 组帧 / 解帧。字段顺序与 Dart、TypeScript 端保持一致。 */
object Wire {
    val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = false
    }

    fun parse(text: String): Frame {
        val root = try {
            json.parseToJsonElement(text).jsonObject
        } catch (error: Exception) {
            throw ProtocolException("不是合法的 JSON 帧")
        }
        val version = root["v"]?.jsonPrimitive?.int
        if (version != null && version != PROTOCOL_VERSION) {
            throw ProtocolException("协议版本不兼容：本端 " + PROTOCOL_VERSION + "，对端 " + version)
        }
        val type = root["type"]?.jsonPrimitive?.contentOrNull ?: throw ProtocolException("帧缺少 type")
        val body = root["body"] as? JsonObject ?: JsonObject(emptyMap())
        val id = root["id"]?.jsonPrimitive?.contentOrNull
        return Frame(type, id, body)
    }

    fun frame(type: String, body: JsonObject): JsonObject = buildJsonObject {
        put("v", JsonPrimitive(PROTOCOL_VERSION))
        put("type", JsonPrimitive(type))
        put("body", body)
    }

    fun hello(
        deviceId: String,
        name: String,
        platform: String,
        appVersion: String,
        since: Long,
        clientNonceBase64: String,
        proofBase64: String,
        lastMessageId: String? = null,
        deletionGeneration: String? = null,
        deletionCursor: Long = 0L,
        fullSyncPending: Boolean = false,
    ): String =
        frame(
            "hello",
            buildJsonObject {
                put("deviceId", JsonPrimitive(deviceId))
                put("deviceName", JsonPrimitive(name))
                put("platform", JsonPrimitive(platform))
                put("appVersion", JsonPrimitive(appVersion))
                put("since", JsonPrimitive(since))
                put("clientNonce", JsonPrimitive(clientNonceBase64))
                put("proof", JsonPrimitive(proofBase64))
                if (lastMessageId != null) put("lastMessageId", JsonPrimitive(lastMessageId))
                if (deletionGeneration != null) put("deletionGeneration", JsonPrimitive(deletionGeneration))
                put("deletionCursor", JsonPrimitive(deletionCursor))
                if (fullSyncPending) put("fullSyncPending", JsonPrimitive(true))
            },
        ).toString()

    fun pairRequest(
        token: String,
        deviceName: String,
        publicKeyBase64: String,
        clientNonceBase64: String,
        appVersion: String = "2.1.0",
    ): String =
        frame(
            "pair.request",
            buildJsonObject {
                put("token", JsonPrimitive(token))
                put("deviceName", JsonPrimitive(deviceName))
                put("devicePublicKey", JsonPrimitive(publicKeyBase64))
                put("appVersion", JsonPrimitive(appVersion))
                put("clientNonce", JsonPrimitive(clientNonceBase64))
            },
        ).toString()

    /** 空间：一条帧带 op + 任意 payload。 */
    fun space(op: String, payload: JsonObject = JsonObject(emptyMap())): String =
        frame(
            "space",
            buildJsonObject {
                put("op", JsonPrimitive(op))
                put("payload", payload)
            },
        ).toString()

    /** 装扮：和 space 同构，op + payload。 */
    fun deco(op: String, payload: JsonObject = JsonObject(emptyMap())): String =
        frame(
            "deco",
            buildJsonObject {
                put("op", JsonPrimitive(op))
                put("payload", payload)
            },
        ).toString()

    /** 日历：和 space/deco 同构，op + payload（get/save/complete/snooze/delete → state/refresh/saved/error）。 */
    fun calendar(op: String, payload: JsonObject = JsonObject(emptyMap())): String =
        frame(
            "calendar",
            buildJsonObject {
                put("op", JsonPrimitive(op))
                put("payload", payload)
            },
        ).toString()

    fun message(message: ChatMessage): JsonObject = frame("msg", message.toJson())

    fun ack(messageId: String, status: String): String =
        frame(
            "ack",
            buildJsonObject {
                put("messageId", JsonPrimitive(messageId))
                put("status", JsonPrimitive(status))
            },
        ).toString()

    /** 让主机把这条也删掉（否则下次同步又会被拉回来） */
    fun delete(messageId: String, chatId: String): String =
        frame(
            "delete",
            buildJsonObject {
                put("messageId", JsonPrimitive(messageId))
                put("chatId", JsonPrimitive(chatId))
            },
        ).toString()

    fun deletionsAck(ids: List<String>): String =
        frame(
            "deletions.ack",
            buildJsonObject {
                put("ids", kotlinx.serialization.json.JsonArray(ids.map { JsonPrimitive(it) }))
            },
        ).toString()

    fun deletionSnapshotAck(snapshotId: String, generation: String, through: Long): String =
        frame(
            "deletion.snapshot.ack",
            buildJsonObject {
                put("snapshotId", JsonPrimitive(snapshotId))
                put("generation", JsonPrimitive(generation))
                put("through", JsonPrimitive(through))
            },
        ).toString()

    fun typing(chatId: String, typing: Boolean): String =
        frame(
            "typing",
            buildJsonObject {
                put("chatId", JsonPrimitive(chatId))
                put("typing", JsonPrimitive(typing))
            },
        ).toString()

    fun syncRequest(after: Long, limit: Int = 200): String =
        frame(
            "sync.req",
            buildJsonObject {
                put("after", JsonPrimitive(after))
                put("limit", JsonPrimitive(limit))
            },
        ).toString()

    fun syncComplete(generation: String, cursor: Long): String =
        frame(
            "sync.complete",
            buildJsonObject {
                put("generation", JsonPrimitive(generation))
                put("cursor", JsonPrimitive(cursor))
            },
        ).toString()

    /** DeepSeek 服务状态：op=get 取当前值 / op=refresh 手动刷新；主机回 type=deepseek-status + status。 */
    fun deepSeekStatus(op: String): String =
        frame(
            "deepseek-status",
            buildJsonObject {
                put("op", JsonPrimitive(op))
            },
        ).toString()

    fun ping(): String = frame("ping", JsonObject(emptyMap())).toString()
    fun pong(): String = frame("pong", JsonObject(emptyMap())).toString()
}
