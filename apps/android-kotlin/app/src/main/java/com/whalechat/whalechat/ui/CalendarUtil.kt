package com.whalechat.whalechat.ui

import com.whalechat.whalechat.protocol.CalendarItem
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** 日历 / 任务 / 提醒共用的小工具：日期计算、展示文案、徽标。纯函数，和桌面端 calendar-util 保持一致。 */

const val CALENDAR_KIND_EVENT = "event"
const val CALENDAR_KIND_TASK = "task"
const val CALENDAR_KIND_REMINDER = "reminder"

const val CALENDAR_REPEAT_NONE = "none"
const val CALENDAR_REPEAT_DAILY = "daily"
const val CALENDAR_REPEAT_WEEKLY = "weekly"
const val CALENDAR_REPEAT_MONTHLY = "monthly"

/** 和主机 CALENDAR_MISSED_MS=120000 保持一致：超过 2 分钟算错过。 */
const val CALENDAR_MISSED_MS = 120_000L

const val CALENDAR_SCOPE_SINGLE = "single"
const val CALENDAR_SCOPE_FUTURE = "future"

val KIND_LABEL: Map<String, String> = mapOf(
    CALENDAR_KIND_EVENT to "日程",
    CALENDAR_KIND_TASK to "任务",
    CALENDAR_KIND_REMINDER to "提醒",
)

val REPEAT_LABEL: Map<String, String> = mapOf(
    CALENDAR_REPEAT_NONE to "不重复",
    CALENDAR_REPEAT_DAILY to "每天",
    CALENDAR_REPEAT_WEEKLY to "每周",
    CALENDAR_REPEAT_MONTHLY to "每月",
)

/** 提前提醒可选项（提醒类型不支持提前，固定到点）。 */
val REMIND_OPTIONS: List<Pair<Int, String>> = listOf(
    -1 to "不提醒",
    0 to "到点提醒",
    5 to "提前 5 分钟",
    10 to "提前 10 分钟",
    15 to "提前 15 分钟",
    30 to "提前 30 分钟",
)

val REPEAT_OPTIONS: List<Pair<String, String>> = listOf(
    CALENDAR_REPEAT_NONE to "不重复",
    CALENDAR_REPEAT_DAILY to "每天",
    CALENDAR_REPEAT_WEEKLY to "每周",
    CALENDAR_REPEAT_MONTHLY to "每月",
)

val WEEKDAYS: List<String> = listOf("一", "二", "三", "四", "五", "六", "日")

private val MOOD_EMOJI: Map<String, String> = mapOf(
    "开心" to "😊",
    "平静" to "😌",
    "想你" to "🥰",
    "累" to "😮‍💨",
    "困" to "🥱",
    "难过" to "😢",
    "生气" to "😤",
    "兴奋" to "🤩",
)

fun moodEmoji(mood: String): String = if (mood.isBlank()) "" else MOOD_EMOJI[mood] ?: "🙂"

private fun pad2(value: Int): String = value.toString().padStart(2, '0')

fun toDateStr(date: LocalDate): String = date.year.toString() + "-" + pad2(date.monthValue) + "-" + pad2(date.dayOfMonth)

fun todayStr(): String = toDateStr(LocalDate.now())

/** 本地时区的 YYYY-MM-DD → LocalDate；非法返回 null。 */
fun parseDateStr(value: String?): LocalDate? {
    if (value == null || !Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(value)) return null
    return runCatching { LocalDate.parse(value) }.getOrNull()
}

fun addDaysStr(date: String, days: Long): String {
    val parsed = parseDateStr(date) ?: return date
    return toDateStr(parsed.plusDays(days))
}

/** 2026-12-26 → 2026年12月26日 */
fun formatDateCN(date: String): String {
    val parsed = parseDateStr(date) ?: return date
    return parsed.year.toString() + "年" + parsed.monthValue + "月" + parsed.dayOfMonth + "日"
}

/** 2026-12-26 → 周六 */
fun weekdayCN(date: String): String {
    val parsed = parseDateStr(date) ?: return ""
    return "周" + "日一二三四五六"[parsed.dayOfWeek.value % 7]
}

/** 列表里的短日期：今天/明天/后天/12月27日 周日 */
fun shortDayLabel(date: String, today: String = todayStr()): String {
    if (date == today) return "今天"
    if (date == addDaysStr(today, 1)) return "明天"
    if (date == addDaysStr(today, 2)) return "后天"
    val parsed = parseDateStr(date) ?: return date
    return parsed.monthValue.toString() + "月" + parsed.dayOfMonth + "日 " + weekdayCN(date)
}

fun monthLabel(year: Int, month: Int): String = year.toString() + "年" + month + "月"

/** 月份加减（跨年安全）。 */
fun shiftMonth(year: Int, month: Int, delta: Int): Pair<Int, Int> {
    val total = year * 12 + (month - 1) + delta
    val nextYear = Math.floorDiv(total, 12)
    val nextMonth = Math.floorMod(total, 12) + 1
    return nextYear to nextMonth
}

data class CalendarMonthCell(val date: String, val inMonth: Boolean)

/** 月历格子：周一起始，补齐上下月；5 周或 6 周自适应。 */
fun buildMonthCells(year: Int, month: Int): List<CalendarMonthCell> {
    val first = LocalDate.of(year, month, 1)
    // DayOfWeek: 周一=1…周日=7；转成周一为 0 的偏移
    val offset = first.dayOfWeek.value - 1
    val days = YearMonth.of(year, month).lengthOfMonth()
    val total = ((offset + days + 6) / 7) * 7
    return (0 until total).map { index ->
        val date = first.minusDays(offset.toLong()).plusDays(index.toLong())
        CalendarMonthCell(toDateStr(date), date.monthValue == month)
    }
}

/** 月历可见范围（含上下月补位），也就是要向主机请求的 from/to。 */
fun monthGridRange(year: Int, month: Int): Pair<String, String> {
    val cells = buildMonthCells(year, month)
    return cells.first().date to cells.last().date
}

/** 与主机一致的排序：date ASC、startTime ASC（空最后）、createdAt ASC。 */
fun sortCalendarItems(items: List<CalendarItem>): List<CalendarItem> = items.sortedWith(
    compareBy<CalendarItem>(
        { it.date ?: "9999-12-31" },
        { it.startTime ?: "99:99" },
        { it.createdAt },
    ),
)

/** 卡片上的时间文案：日程 start–end；任务 截止 HH:mm；提醒 HH:mm。 */
fun itemTimeLabel(item: CalendarItem): String = when (item.kind) {
    CALENDAR_KIND_EVENT -> {
        if (item.startTime.isNullOrBlank()) "" else if (item.endTime.isNullOrBlank()) item.startTime else item.startTime + "–" + item.endTime
    }
    CALENDAR_KIND_TASK -> if (item.startTime.isNullOrBlank()) "" else "截止 " + item.startTime
    else -> item.startTime ?: ""
}

/**
 * 是否已错过：未完成且（日期已过；或就是今天、提醒时间已过去超过 2 分钟且不在稍后中）。
 * 与主机 CALENDAR_MISSED_MS=120000 保持一致。
 */
fun isItemMissed(item: CalendarItem, now: Long = System.currentTimeMillis(), today: String = todayStr()): Boolean {
    if (item.done || item.date == null) return false
    if (item.date < today) return true
    if (item.date > today) return false
    val remindAt = item.remindAt ?: return false
    val snoozeUntil = item.snoozeUntil
    if (snoozeUntil != null && snoozeUntil > now) return false
    return remindAt < now - CALENDAR_MISSED_MS
}

data class CalendarBadge(val label: String, val tone: String)

/** 卡片上的徽标：重复 / 提前 / 稍后 / 已错过 / 作者。tone 用于配色。 */
fun itemBadges(item: CalendarItem, now: Long = System.currentTimeMillis(), today: String = todayStr()): List<CalendarBadge> {
    val badges = mutableListOf<CalendarBadge>()
    if (item.repeat != CALENDAR_REPEAT_NONE) {
        badges.add(CalendarBadge(REPEAT_LABEL[item.repeat] ?: item.repeat, "repeat"))
    }
    if (item.kind != CALENDAR_KIND_REMINDER && item.remindBefore >= 0) {
        badges.add(
            CalendarBadge(
                if (item.remindBefore == 0) "到点提醒" else "提前 " + item.remindBefore + " 分钟",
                "remind",
            ),
        )
    }
    val snoozeUntil = item.snoozeUntil
    if (snoozeUntil != null && snoozeUntil > now) {
        badges.add(CalendarBadge("稍后至 " + clockLabel(snoozeUntil), "snooze"))
    }
    if (isItemMissed(item, now, today)) badges.add(CalendarBadge("已错过", "missed"))
    when (item.author) {
        "dsh" -> badges.add(CalendarBadge("大肥鱼", "author"))
        "mobile" -> badges.add(CalendarBadge("手机", "author"))
    }
    return badges
}

/** epoch ms → 本地 HH:mm。 */
fun clockLabel(epochMs: Long): String {
    val time = Instant.ofEpochMilli(epochMs).atZone(ZoneId.systemDefault()).toLocalTime()
    return pad2(time.hour) + ":" + pad2(time.minute)
}

/** epoch ms → 本地 yyyy-MM-dd。 */
fun dateOfEpoch(epochMs: Long): String =
    toDateStr(Instant.ofEpochMilli(epochMs).atZone(ZoneId.systemDefault()).toLocalDate())

/** 解析 HH:mm 为 LocalTime；非法返回 null。 */
fun parseTimeStr(value: String?): LocalTime? {
    if (value == null) return null
    val match = Regex("^(\\d{1,2}):(\\d{2})$").matchEntire(value.trim()) ?: return null
    val hour = match.groupValues[1].toIntOrNull() ?: return null
    val minute = match.groupValues[2].toIntOrNull() ?: return null
    if (hour !in 0..23 || minute !in 0..59) return null
    return LocalTime.of(hour, minute)
}

fun normalizeTime(hour: Int, minute: Int): String = pad2(hour) + ":" + pad2(minute)

/** 把日期 + 时间拼成本地时间戳（本地提醒排程用）。 */
fun localEpoch(date: String, time: String): Long? {
    val day = parseDateStr(date) ?: return null
    val clock = parseTimeStr(time) ?: return null
    return LocalDateTime.of(day, clock).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
}

/** 日记按创建时间升序。 */
fun sortDiariesByTime(list: List<com.whalechat.whalechat.protocol.CalendarDiary>): List<com.whalechat.whalechat.protocol.CalendarDiary> =
    list.sortedWith(compareBy({ it.date }, { it.createdAt }))

/** 只取日期部分（给提醒排程用）：优先 remindAt，兜底按 date+startTime。 */
fun itemRemindAt(item: CalendarItem): Long? {
    item.remindAt?.let { return it }
    val date = item.date ?: return null
    return when (item.kind) {
        CALENDAR_KIND_REMINDER -> item.startTime?.let { localEpoch(date, it) }
        CALENDAR_KIND_EVENT -> item.startTime?.let { localEpoch(date, it) }
        else -> null
    }
}
