package com.whalechat.whalechat.ui

import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_GREGORIAN
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_SOLAR_TERM
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_STATUTORY
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_TRADITIONAL
import com.whalechat.whalechat.protocol.CALENDAR_HOLIDAY_REST
import com.whalechat.whalechat.protocol.CALENDAR_HOLIDAY_WORK
import com.whalechat.whalechat.protocol.CalendarDayInfo
import com.whalechat.whalechat.protocol.CalendarFestival
import com.whalechat.whalechat.protocol.CalendarState
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** v1.4 月历格主标签 / 休班角标 / 选中日全部节日展示的纯函数测试。 */
class CalendarDaysTest {
    private fun day(
        date: String,
        holiday: String? = null,
        holidayName: String? = null,
        vararg festivals: Pair<String, String>,
    ) = CalendarDayInfo(
        date = date,
        holiday = holiday,
        holidayName = holidayName,
        festivals = festivals.map { CalendarFestival(it.first, it.second) },
    )

    @Test
    fun holidayBadgeLabels() {
        assertEquals("休", holidayBadgeLabel(CALENDAR_HOLIDAY_REST))
        assertEquals("班", holidayBadgeLabel(CALENDAR_HOLIDAY_WORK))
        assertNull(holidayBadgeLabel(null))
        assertNull(holidayBadgeLabel(""))
        assertNull(holidayBadgeLabel("holiday"))
        assertNull(holidayBadgeLabel("REST"))
    }

    @Test
    fun primaryLabelFollowsPriority() {
        // 法定 > 传统 > 节气 > 公历
        val all = day(
            "2027-02-06", "rest", "春节",
            "春节" to CALENDAR_FESTIVAL_STATUTORY,
            "除夕" to CALENDAR_FESTIVAL_TRADITIONAL,
            "立春" to CALENDAR_FESTIVAL_SOLAR_TERM,
            "情人节" to CALENDAR_FESTIVAL_GREGORIAN,
        )
        assertEquals("春节", primaryDayLabel(all))
        assertEquals(CALENDAR_FESTIVAL_STATUTORY, primaryDayKind(all))

        assertEquals(
            "除夕",
            primaryDayLabel(
                day("2027-02-05", null, null, "除夕" to CALENDAR_FESTIVAL_TRADITIONAL, "立春" to CALENDAR_FESTIVAL_SOLAR_TERM),
            ),
        )
        assertEquals(
            "冬至",
            primaryDayLabel(
                day("2026-12-22", null, null, "冬至" to CALENDAR_FESTIVAL_SOLAR_TERM, "圣诞节" to CALENDAR_FESTIVAL_GREGORIAN),
            ),
        )
        assertEquals(
            "圣诞节",
            primaryDayLabel(day("2026-12-25", null, null, "圣诞节" to CALENDAR_FESTIVAL_GREGORIAN)),
        )
        assertEquals(CALENDAR_FESTIVAL_GREGORIAN, primaryDayKind(day("2026-12-25", null, null, "圣诞节" to CALENDAR_FESTIVAL_GREGORIAN)))
        assertEquals(CALENDAR_FESTIVAL_SOLAR_TERM, primaryDayKind(day("2026-12-22", null, null, "冬至" to CALENDAR_FESTIVAL_SOLAR_TERM)))
        assertEquals(CALENDAR_FESTIVAL_TRADITIONAL, primaryDayKind(day("2027-02-05", null, null, "除夕" to CALENDAR_FESTIVAL_TRADITIONAL)))
    }

    @Test
    fun primaryLabelUsesPriorityNotInputOrder() {
        // 即便直接构造出乱序 festivals，也按优先级取主标签而不是取第一个
        val unsorted = day(
            "2026-10-01", null, null,
            "国庆节" to CALENDAR_FESTIVAL_GREGORIAN,
            "中秋节" to CALENDAR_FESTIVAL_TRADITIONAL,
            "寒露" to CALENDAR_FESTIVAL_SOLAR_TERM,
            "国庆节" to CALENDAR_FESTIVAL_STATUTORY,
        )
        assertEquals("国庆节", primaryDayLabel(unsorted))
        assertEquals(CALENDAR_FESTIVAL_STATUTORY, primaryDayKind(unsorted))
    }

    @Test
    fun primaryLabelFallsBackToHolidayName() {
        // 国庆长假中的非节日天：没有 festivals，靠 holidayName 显示主标签
        val span = day("2026-10-03", "rest", "国庆节")
        assertEquals("国庆节", primaryDayLabel(span))
        assertEquals(CALENDAR_FESTIVAL_STATUTORY, primaryDayKind(span))

        // 调休上班日：没有 festivals 时也回退假期名，配合「班」角标
        val makeUp = day("2026-10-10", "work", "国庆节")
        assertEquals("国庆节", primaryDayLabel(makeUp))
        assertEquals(CALENDAR_FESTIVAL_STATUTORY, primaryDayKind(makeUp))

        // 调休上班日恰好也是公历节日：格子主标签显示当天真正的节日（情人节），班角标另示调休
        val makeUpOnFestival = day("2026-02-14", "work", "春节", "情人节" to CALENDAR_FESTIVAL_GREGORIAN)
        assertEquals("情人节", primaryDayLabel(makeUpOnFestival))
        assertEquals(CALENDAR_FESTIVAL_GREGORIAN, primaryDayKind(makeUpOnFestival))
    }

    @Test
    fun ordinaryDayHasNoLabel() {
        assertNull(primaryDayLabel(null))
        assertNull(primaryDayKind(null))
        assertNull(primaryDayLabel(day("2026-12-23")))
        assertNull(primaryDayKind(day("2026-12-23")))
    }

    @Test
    fun displayEntriesListHolidayNameAndAllFestivals() {
        // 法定节日日：假期名与节日同名只出现一次；多个节日全部保留
        val national = day(
            "2026-10-01", "rest", "国庆节",
            "国庆节" to CALENDAR_FESTIVAL_STATUTORY,
            "中秋节" to CALENDAR_FESTIVAL_TRADITIONAL,
        )
        assertEquals(
            listOf(
                CalendarDayEntry("国庆节", CALENDAR_FESTIVAL_STATUTORY),
                CalendarDayEntry("中秋节", CALENDAR_FESTIVAL_TRADITIONAL),
            ),
            dayDisplayEntries(national),
        )
        assertEquals(listOf("国庆节", "中秋节"), dayDisplayNames(national))

        // 长假中的非节日天：只有假期名
        assertEquals(
            listOf(CalendarDayEntry("国庆节", CALENDAR_FESTIVAL_STATUTORY)),
            dayDisplayEntries(day("2026-10-03", "rest", "国庆节")),
        )

        // 调休上班日 + 当天节日：先给所属假期（法定样式），再给节日/节气（按优先级）
        val makeUp = day(
            "2026-02-14", "work", "春节",
            "情人节" to CALENDAR_FESTIVAL_GREGORIAN,
            "立春" to CALENDAR_FESTIVAL_SOLAR_TERM,
        )
        assertEquals(
            listOf(
                CalendarDayEntry("春节", CALENDAR_FESTIVAL_STATUTORY),
                CalendarDayEntry("立春", CALENDAR_FESTIVAL_SOLAR_TERM),
                CalendarDayEntry("情人节", CALENDAR_FESTIVAL_GREGORIAN),
            ),
            dayDisplayEntries(makeUp),
        )

        // 无休班信息：全部节日/节气按优先级排序、同名去重（冬至保留 statutory）
        val solarTerm = day(
            "2026-12-22", null, null,
            "圣诞节" to CALENDAR_FESTIVAL_GREGORIAN,
            "冬至" to CALENDAR_FESTIVAL_SOLAR_TERM,
            "冬至" to CALENDAR_FESTIVAL_STATUTORY,
        )
        assertEquals(
            listOf(
                CalendarDayEntry("冬至", CALENDAR_FESTIVAL_STATUTORY),
                CalendarDayEntry("圣诞节", CALENDAR_FESTIVAL_GREGORIAN),
            ),
            dayDisplayEntries(solarTerm),
        )

        assertTrue(dayDisplayEntries(null).isEmpty())
        assertTrue(dayDisplayNames(null).isEmpty())
        assertTrue(dayDisplayEntries(day("2026-12-23")).isEmpty())
    }

    @Test
    fun calendarDayMapIndexesByDate() {
        val days = listOf(
            day("2026-12-22", null, null, "冬至" to CALENDAR_FESTIVAL_SOLAR_TERM),
            day("2026-12-25", "rest", "圣诞节", "圣诞节" to CALENDAR_FESTIVAL_GREGORIAN),
        )
        val map = calendarDayMap(days)
        assertEquals(2, map.size)
        assertEquals("冬至", primaryDayLabel(map["2026-12-22"]))
        assertEquals("休", holidayBadgeLabel(map["2026-12-25"]?.holiday))
        assertNull(map["2026-12-24"])
        assertTrue(calendarDayMap(emptyList()).isEmpty())
    }

    @Test
    fun kindHelpers() {
        assertTrue(isMajorFestivalKind(CALENDAR_FESTIVAL_STATUTORY))
        assertTrue(isMajorFestivalKind(CALENDAR_FESTIVAL_TRADITIONAL))
        assertFalse(isMajorFestivalKind(CALENDAR_FESTIVAL_SOLAR_TERM))
        assertFalse(isMajorFestivalKind(CALENDAR_FESTIVAL_GREGORIAN))
        assertFalse(isMajorFestivalKind(null))
        assertFalse(isMajorFestivalKind("other"))

        assertEquals(CALENDAR_FESTIVAL_STATUTORY, normalizedFestivalKind("statutory"))
        assertEquals(CALENDAR_FESTIVAL_TRADITIONAL, normalizedFestivalKind("traditional"))
        assertEquals(CALENDAR_FESTIVAL_SOLAR_TERM, normalizedFestivalKind("solarTerm"))
        assertEquals(CALENDAR_FESTIVAL_GREGORIAN, normalizedFestivalKind("gregorian"))
        assertEquals(CALENDAR_FESTIVAL_GREGORIAN, normalizedFestivalKind("unknown"))
        assertEquals(CALENDAR_FESTIVAL_GREGORIAN, normalizedFestivalKind(null))
    }

    @Test
    fun stateDaysFeedGridAndHeader() {
        // 从主机 calendar.state JSON（含 days）→ CalendarState → 月历/选中日展示辅助函数
        val state = CalendarState.fromJson(
            Json.parseToJsonElement(
                """
                {
                  "from": "2027-02-01",
                  "to": "2027-02-28",
                  "items": [],
                  "undated": [],
                  "diaries": [],
                  "days": [
                    { "date": "2027-02-05", "holiday": "rest", "holidayName": "春节", "festivals": [
                      { "name": "除夕", "kind": "traditional" },
                      { "name": "立春", "kind": "solarTerm" }
                    ] },
                    { "date": "2027-02-06", "holiday": "rest", "holidayName": "春节", "festivals": [
                      { "name": "春节", "kind": "statutory" },
                      { "name": "立春", "kind": "solarTerm" }
                    ] },
                    { "date": "2027-02-28", "holiday": "work", "holidayName": "春节", "festivals": [] }
                  ]
                }
                """.trimIndent(),
            ).jsonObject,
        )!!
        val map = calendarDayMap(state.days)

        // 2/5 除夕：主标签传统节日、角标休、头部列出全部
        val eve = map["2027-02-05"]
        assertEquals("除夕", primaryDayLabel(eve))
        assertEquals("休", holidayBadgeLabel(eve?.holiday))
        assertEquals(listOf("春节", "除夕", "立春"), dayDisplayNames(eve))

        // 2/6 春节
        val cny = map["2027-02-06"]
        assertEquals("春节", primaryDayLabel(cny))
        assertEquals(listOf("春节", "立春"), dayDisplayNames(cny))

        // 2/28 调休上班：无节日 → 回退假期名 + 班角标
        val work = map["2027-02-28"]
        assertEquals("春节", primaryDayLabel(work))
        assertEquals("班", holidayBadgeLabel(work?.holiday))
        assertEquals(listOf("春节"), dayDisplayNames(work))

        // 没有 days 的日子不显示任何标签
        assertNull(primaryDayLabel(map["2027-02-10"]))
        assertNull(holidayBadgeLabel(map["2027-02-10"]?.holiday))
        assertTrue(dayDisplayNames(map["2027-02-10"]).isEmpty())
    }
}
