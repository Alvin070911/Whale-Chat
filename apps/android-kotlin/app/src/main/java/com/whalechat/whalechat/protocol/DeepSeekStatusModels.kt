package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** DeepSeek 官方状态页（徽标 / 公告框点击打开）。 */
const val DEEPSEEK_STATUS_PAGE_URL = "https://status.deepseek.com/"

private val REPORTED_STATES = listOf("operational", "degraded", "partial_outage", "full_outage", "maintenance")
private val KNOWN_STATES = REPORTED_STATES + "unknown"

/** 与 issue 约定一致的状态文案。 */
val DEEPSEEK_STATUS_LABELS: Map<String, String> = mapOf(
    "operational" to "运行正常",
    "degraded" to "性能下降",
    "partial_outage" to "部分中断",
    "full_outage" to "服务中断",
    "maintenance" to "维护中",
    "unknown" to "状态未知",
)

fun deepSeekStatusState(raw: String?): String =
    if (raw != null && raw in KNOWN_STATES) raw else "unknown"

fun deepSeekStatusLabel(raw: String?): String =
    DEEPSEEK_STATUS_LABELS[deepSeekStatusState(raw)] ?: "状态未知"

/** 状态语义色：深浅主题各一套（与桌面 status.css 的 --ds-color 保持一致）。 */
fun deepSeekToneArgb(raw: String?, dark: Boolean): Long {
    return when (deepSeekStatusState(raw)) {
        "operational" -> if (dark) 0xFF57D98F else 0xFF158A4E
        "degraded" -> if (dark) 0xFFFFC65C else 0xFFA86400
        "partial_outage" -> if (dark) 0xFFFFC65C else 0xFFA86400
        "full_outage" -> if (dark) 0xFFFF7A86 else 0xFFD2374A
        "maintenance" -> if (dark) 0xFF63CDF0 else 0xFF0B83AD
        else -> if (dark) 0xFFB6BCC6 else 0xFF6B7280
    }
}

data class DeepSeekStatusEvent(
    val id: String = "",
    val title: String = "",
    val phase: String = "",
    val impact: String? = null,
    val updatedAt: String = "",
    val startsAt: String = "",
    val lastUpdateMessage: String? = null,
    val affectedComponents: List<String> = emptyList(),
)

/** 主机 deepseek-status 帧的 status（与桌面 DeepSeekStatus 同构）。 */
data class DeepSeekStatusInfo(
    val state: String = "unknown",
    val reportedState: String? = null,
    val checking: Boolean = false,
    val stale: Boolean = false,
    val checkedAt: Long? = null,
    val validatedAt: Long? = null,
    val error: String? = null,
    val pageName: String = "DeepSeek",
    val ongoingIncidents: List<DeepSeekStatusEvent> = emptyList(),
    val inProgressMaintenances: List<DeepSeekStatusEvent> = emptyList(),
    val scheduledMaintenances: List<DeepSeekStatusEvent> = emptyList(),
) {
    val normalizedState: String get() = deepSeekStatusState(state)
    val label: String get() = deepSeekStatusLabel(state)
    val isNonNormal: Boolean
        get() = normalizedState == "degraded" || normalizedState == "partial_outage" ||
            normalizedState == "full_outage" || normalizedState == "maintenance"

    /** 只有非正常或进行中事件才提示；unknown 不显示误导性故障公告。 */
    val shouldShowBanner: Boolean
        get() = normalizedState != "unknown" &&
            (isNonNormal || ongoingIncidents.isNotEmpty() || inProgressMaintenances.isNotEmpty())
}

fun formatDeepSeekClock(ms: Long?): String {
    if (ms == null) return ""
    return try {
        SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(ms))
    } catch (_: Exception) {
        ""
    }
}

/** 徽标短文案：首次加载 / 手动刷新 / 六种状态。 */
fun deepSeekBadgeLabel(status: DeepSeekStatusInfo, refreshing: Boolean): String {
    if (refreshing) return "刷新中…"
    if (status.checking && status.validatedAt == null) return "状态检查中…"
    if (status.checkedAt == null && status.validatedAt == null) return "状态检查中…"
    return status.label
}

fun deepSeekBadgeTitle(status: DeepSeekStatusInfo, refreshing: Boolean): String {
    val parts = mutableListOf("DeepSeek 服务状态：" + deepSeekBadgeLabel(status, refreshing))
    status.validatedAt?.let { parts.add("更新于 " + formatDeepSeekClock(it)) }
    if (status.stale) parts.add("状态已过期，可能不是最新")
    status.error?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
    parts.add("点击查看官方状态页")
    return parts.joinToString("；")
}

data class DeepSeekAnnouncement(
    val state: String,
    val stateLabel: String,
    val title: String,
    val detail: String,
)

fun deepSeekAnnouncement(status: DeepSeekStatusInfo): DeepSeekAnnouncement? {
    if (!status.shouldShowBanner) return null
    val state = status.normalizedState
    val stateLabel = deepSeekStatusLabel(state)
    val event = status.ongoingIncidents.firstOrNull() ?: status.inProgressMaintenances.firstOrNull()
    val title = event?.title?.trim()?.takeIf { it.isNotEmpty() } ?: ("DeepSeek 服务状态：" + stateLabel)
    val details = mutableListOf<String>()
    if (event != null) details.add(stateLabel)
    val message = event?.lastUpdateMessage?.trim().orEmpty()
    if (message.isNotEmpty()) {
        details.add(message)
    } else if (!event?.affectedComponents.isNullOrEmpty()) {
        details.add("影响：" + event!!.affectedComponents.take(2).joinToString("、"))
    }
    val extra = status.ongoingIncidents.size + status.inProgressMaintenances.size - 1
    if (extra > 0) details.add("另有 $extra 个进行中的事件")
    val updated = formatDeepSeekClock(status.validatedAt)
    if (updated.isNotEmpty()) details.add("更新于 $updated")
    return DeepSeekAnnouncement(state, stateLabel, title, details.joinToString(" · "))
}

/** 解析主机 WS deepseek-status 帧里的 status 对象；缺字段按未知/默认兜底。 */
fun parseDeepSeekStatus(payload: JsonObject?): DeepSeekStatusInfo? {
    if (payload == null) return null
    val page = (payload["page"] as? JsonObject)?.str("name")?.trim()?.takeIf { it.isNotEmpty() } ?: "DeepSeek"
    return DeepSeekStatusInfo(
        state = deepSeekStatusState(payload.str("state")),
        reportedState = payload.str("reportedState")?.takeIf { it in REPORTED_STATES },
        checking = payload.bool("checking") ?: false,
        stale = payload.bool("stale") ?: false,
        checkedAt = payload.number("checkedAt"),
        validatedAt = payload.number("validatedAt"),
        error = payload.str("error")?.takeIf { it.isNotBlank() },
        pageName = page,
        ongoingIncidents = parseDeepSeekEvents(payload["ongoingIncidents"]),
        inProgressMaintenances = parseDeepSeekEvents(payload["inProgressMaintenances"]),
        scheduledMaintenances = parseDeepSeekEvents(payload["scheduledMaintenances"]),
    )
}

private fun parseDeepSeekEvents(raw: JsonElement?): List<DeepSeekStatusEvent> {
    val array = raw as? JsonArray ?: return emptyList()
    return array.mapNotNull { element ->
        val obj = element as? JsonObject ?: return@mapNotNull null
        val title = obj.str("title")?.trim().orEmpty()
        if (title.isEmpty()) return@mapNotNull null
        // 主机下发的是驼峰（lastUpdate / affectedComponents / updatedAt）；同时兼容官方原始蛇形字段。
        val lastUpdate = (obj["lastUpdate"] ?: obj["last_update"]) as? JsonObject
        val lastMessage = lastUpdate
            ?.takeIf { it.str("at") != null }
            ?.str("message")
            ?.takeIf { it.isNotBlank() }
        val rawComponents = obj["affectedComponents"] ?: obj["affected_components"]
        val components = when (rawComponents) {
            is JsonArray -> rawComponents.mapNotNull { element ->
                when (element) {
                    is JsonPrimitive -> element.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                    is JsonObject -> element.str("name")?.trim()?.takeIf { it.isNotEmpty() }
                    else -> null
                }
            }
            else -> emptyList()
        }
        DeepSeekStatusEvent(
            id = obj.str("id").orEmpty(),
            title = title,
            phase = obj.str("phase").orEmpty(),
            impact = obj.str("impact")?.takeIf { it in REPORTED_STATES },
            updatedAt = (obj.str("updatedAt") ?: obj.str("updated_at")).orEmpty(),
            startsAt = (obj.str("startsAt") ?: obj.str("starts_at")).orEmpty(),
            lastUpdateMessage = lastMessage,
            affectedComponents = components,
        )
    }.take(20)
}

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
private fun JsonObject.number(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull
