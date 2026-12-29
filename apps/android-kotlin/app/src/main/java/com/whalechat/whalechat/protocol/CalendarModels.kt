package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * 日历 / 任务 / 提醒的数据模型（与主机 CalendarItem、DiaryRow 字段一一对应）。
 * 主机输出所有字段（空值显式 null）；这里按可选安全解析，缺字段给默认值，坏数据不崩。
 */

fun JsonObject.calString(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

fun JsonObject.calLong(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

fun JsonObject.calInt(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

fun JsonObject.calBool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull

/** 日历条目。date 只有无日期任务为 null；startTime/endTime 为 HH:mm；remindBefore=-1 表示不提醒。 */
data class CalendarItem(
    val id: String,
    val seriesId: String? = null,
    val kind: String = "event",
    val title: String = "",
    val note: String = "",
    val date: String? = null,
    val startTime: String? = null,
    val endTime: String? = null,
    val remindBefore: Int = -1,
    val remindAt: Long? = null,
    val repeat: String = "none",
    val done: Boolean = false,
    val doneAt: Long? = null,
    val remindedAt: Long? = null,
    val snoozeUntil: Long? = null,
    val author: String = "pc",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("id", JsonPrimitive(id))
        put("seriesId", seriesId.toJsonValue())
        put("kind", JsonPrimitive(kind))
        put("title", JsonPrimitive(title))
        put("note", JsonPrimitive(note))
        put("date", date.toJsonValue())
        put("startTime", startTime.toJsonValue())
        put("endTime", endTime.toJsonValue())
        put("remindBefore", JsonPrimitive(remindBefore))
        put("remindAt", remindAt.toJsonValue())
        put("repeat", JsonPrimitive(repeat))
        put("done", JsonPrimitive(done))
        put("doneAt", doneAt.toJsonValue())
        put("remindedAt", remindedAt.toJsonValue())
        put("snoozeUntil", snoozeUntil.toJsonValue())
        put("author", JsonPrimitive(author))
        put("createdAt", JsonPrimitive(createdAt))
        put("updatedAt", JsonPrimitive(updatedAt))
    }

    companion object {
        fun fromJson(obj: JsonObject?): CalendarItem? {
            if (obj == null) return null
            val id = obj.calString("id") ?: return null
            return CalendarItem(
                id = id,
                seriesId = obj.calString("seriesId"),
                kind = obj.calString("kind") ?: "event",
                title = obj.calString("title") ?: "",
                note = obj.calString("note") ?: "",
                date = obj.calString("date"),
                startTime = obj.calString("startTime"),
                endTime = obj.calString("endTime"),
                remindBefore = obj.calInt("remindBefore") ?: -1,
                remindAt = obj.calLong("remindAt"),
                repeat = obj.calString("repeat") ?: "none",
                done = obj.calBool("done") ?: false,
                doneAt = obj.calLong("doneAt"),
                remindedAt = obj.calLong("remindedAt"),
                snoozeUntil = obj.calLong("snoozeUntil"),
                author = obj.calString("author") ?: "pc",
                createdAt = obj.calLong("createdAt") ?: 0L,
                updatedAt = obj.calLong("updatedAt") ?: 0L,
            )
        }

        fun listFromJson(array: JsonArray?): List<CalendarItem> =
            array?.mapNotNull { fromJson(it as? JsonObject) } ?: emptyList()
    }
}

/** 日记里的一个附件（只读展示用）。 */
data class CalendarDiaryMedia(
    val mediaId: String,
    val kind: String = "image",
    val name: String? = null,
    val size: Long? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("mediaId", JsonPrimitive(mediaId))
        put("kind", JsonPrimitive(kind))
        if (name != null) put("name", JsonPrimitive(name))
        if (size != null) put("size", JsonPrimitive(size))
    }

    companion object {
        fun fromJson(obj: JsonObject?): CalendarDiaryMedia? {
            if (obj == null) return null
            val mediaId = obj.calString("mediaId") ?: return null
            return CalendarDiaryMedia(
                mediaId = mediaId,
                kind = obj.calString("kind") ?: "image",
                name = obj.calString("name"),
                size = obj.calLong("size"),
            )
        }
    }
}

/** 日记（Android 只读）：日期、作者、心情、正文、媒体。 */
data class CalendarDiary(
    val id: String,
    val date: String,
    val author: String = "pc",
    val text: String = "",
    val mood: String = "",
    val media: List<CalendarDiaryMedia> = emptyList(),
    val createdAt: Long = 0L,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("id", JsonPrimitive(id))
        put("date", JsonPrimitive(date))
        put("author", JsonPrimitive(author))
        put("text", JsonPrimitive(text))
        put("mood", JsonPrimitive(mood))
        put("media", JsonArray(media.map { it.toJson() }))
        put("createdAt", JsonPrimitive(createdAt))
    }

    companion object {
        fun fromJson(obj: JsonObject?): CalendarDiary? {
            if (obj == null) return null
            val id = obj.calString("id") ?: return null
            val media = (obj["media"] as? JsonArray)?.mapNotNull { CalendarDiaryMedia.fromJson(it as? JsonObject) }
                ?: emptyList()
            return CalendarDiary(
                id = id,
                date = obj.calString("date") ?: "",
                author = obj.calString("author") ?: "pc",
                text = obj.calString("text") ?: "",
                mood = obj.calString("mood") ?: "",
                media = media,
                createdAt = obj.calLong("createdAt") ?: 0L,
            )
        }

        fun listFromJson(array: JsonArray?): List<CalendarDiary> =
            array?.mapNotNull { fromJson(it as? JsonObject) } ?: emptyList()
    }
}

/** 主机 calendar.state 的一整份快照：区间内条目 + 无日期待办 + 该区间只读日记。 */
data class CalendarState(
    val from: String,
    val to: String,
    val items: List<CalendarItem> = emptyList(),
    val undated: List<CalendarItem> = emptyList(),
    val diaries: List<CalendarDiary> = emptyList(),
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("from", JsonPrimitive(from))
        put("to", JsonPrimitive(to))
        put("items", JsonArray(items.map { it.toJson() }))
        put("undated", JsonArray(undated.map { it.toJson() }))
        put("diaries", JsonArray(diaries.map { it.toJson() }))
    }

    companion object {
        fun fromJson(obj: JsonObject?): CalendarState? {
            if (obj == null) return null
            val from = obj.calString("from") ?: return null
            val to = obj.calString("to") ?: return null
            return CalendarState(
                from = from,
                to = to,
                items = CalendarItem.listFromJson(obj["items"] as? JsonArray),
                undated = CalendarItem.listFromJson(obj["undated"] as? JsonArray),
                diaries = CalendarDiary.listFromJson(obj["diaries"] as? JsonArray),
            )
        }
    }
}

/** 当前日历请求/缓存的日期范围（YYYY-MM-DD，闭区间）。 */
data class CalendarRange(val from: String, val to: String)

/** 一次写操作的结果（供弹窗判断保存成功/失败）。 */
data class CalendarOpResult(val seq: Long, val ok: Boolean, val message: String? = null)

private fun String?.toJsonValue(): JsonPrimitive = if (this == null) JsonNull else JsonPrimitive(this)

private fun Long?.toJsonValue(): JsonPrimitive = if (this == null) JsonNull else JsonPrimitive(this)
