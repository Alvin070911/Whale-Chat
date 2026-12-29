package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** v1.4 日历 days（节日/节气/休班）解析与缓存兼容测试。 */
class CalendarModelsTest {
    private fun obj(json: String): JsonObject = Json.parseToJsonElement(json).jsonObject

    private fun day(json: String): CalendarDayInfo? = CalendarDayInfo.fromJson(obj(json))

    @Test
    fun parsesFullDayInfo() {
        val info = day(
            """
            {
              "date": "2027-02-06",
              "holiday": "rest",
              "holidayName": "春节",
              "festivals": [
                { "name": "春节", "kind": "statutory" },
                { "name": "立春", "kind": "solarTerm" }
              ]
            }
            """.trimIndent(),
        )
        assertNotNull(info)
        val parsed = info!!
        assertEquals("2027-02-06", parsed.date)
        assertEquals("rest", parsed.holiday)
        assertEquals("春节", parsed.holidayName)
        assertEquals(listOf("春节", "立春"), parsed.festivals.map { it.name })
        assertEquals(listOf("statutory", "solarTerm"), parsed.festivals.map { it.kind })
    }

    @Test
    fun workdayAndHolidayNameAreTrimmed() {
        val work = day("""{ "date": "2026-02-28", "holiday": "work", "holidayName": " 春节 " }""")!!
        assertEquals("work", work.holiday)
        assertEquals("春节", work.holidayName)
        val rest = day("""{ "date": "2026-10-01", "holiday": " rest ", "holidayName": "国庆节" }""")!!
        assertEquals("rest", rest.holiday)
        assertEquals("国庆节", rest.holidayName)
    }

    @Test
    fun sortsAndDedupesFestivalsByPriority() {
        val info = day(
            """
            {
              "date": "2026-03-08",
              "festivals": [
                { "name": "妇女节", "kind": "gregorian" },
                { "name": "立春", "kind": "solarTerm" },
                { "name": "春节", "kind": "statutory" },
                { "name": "除夕", "kind": "traditional" },
                { "name": "妇女节", "kind": "statutory" },
                { "name": "春节", "kind": "traditional" }
              ]
            }
            """.trimIndent(),
        )!!
        // 法定 > 传统 > 节气 > 公历；同名保留优先级更高者（妇女节保留 statutory、春节保留 statutory）
        assertEquals(listOf("春节", "妇女节", "除夕", "立春"), info.festivals.map { it.name })
        assertEquals(listOf("statutory", "statutory", "traditional", "solarTerm"), info.festivals.map { it.kind })
    }

    @Test
    fun normalizesUnknownKindAndSkipsMalformedFestivals() {
        val info = day(
            """
            {
              "date": "2026-12-22",
              "festivals": [
                { "name": " 冬至 ", "kind": "solarTerm" },
                { "name": "未来节日", "kind": "newKind" },
                { "name": "", "kind": "statutory" },
                { "name": "   ", "kind": "statutory" },
                { "kind": "statutory" },
                "冬至",
                null,
                { "name": "圣诞节", "kind": "gregorian" }
              ]
            }
            """.trimIndent(),
        )!!
        // 未知类型回退为公历（最低优先级）；空名/非对象/缺字段条目跳过；名称 trim
        assertEquals(listOf("冬至", "未来节日", "圣诞节"), info.festivals.map { it.name })
        assertEquals(listOf("solarTerm", "gregorian", "gregorian"), info.festivals.map { it.kind })
    }

    @Test
    fun missingOrInvalidFieldsDegradeSafely() {
        assertNull(CalendarDayInfo.fromJson(null))
        assertNull(day("{}"))
        assertNull(day("""{ "date": "" }"""))
        assertNull(day("""{ "date": "2026-1-1" }"""))
        assertNull(day("""{ "date": "2026-02-30" }"""))
        assertNull(day("""{ "date": "not-a-date" }"""))
        assertNull(day("""{ "date": 20261225 }"""))

        val minimal = day("""{ "date": "2026-12-25" }""")!!
        assertEquals("2026-12-25", minimal.date)
        assertNull(minimal.holiday)
        assertNull(minimal.holidayName)
        assertTrue(minimal.festivals.isEmpty())

        val weird = day(
            """{ "date": "2026-12-25", "holiday": "maybe", "holidayName": "   ", "festivals": "oops" }""",
        )!!
        assertNull(weird.holiday)
        assertNull(weird.holidayName)
        assertTrue(weird.festivals.isEmpty())

        val numericHoliday = day("""{ "date": "2026-12-25", "holiday": 1 }""")!!
        assertNull(numericHoliday.holiday)
    }

    @Test
    fun listFromJsonSkipsBadEntriesSortsAndDedupesDates() {
        val list = CalendarDayInfo.listFromJson(
            Json.parseToJsonElement(
                """
                [
                  { "date": "2026-10-02", "holiday": "rest", "holidayName": "国庆节", "festivals": [] },
                  { "date": "bad" },
                  { "date": "2026-10-01", "holiday": "rest", "holidayName": "国庆节", "festivals": [{ "name": "国庆节", "kind": "statutory" }] },
                  { "date": "2026-10-01", "holiday": "work", "holidayName": "重复日期", "festivals": [] },
                  null,
                  "x"
                ]
                """.trimIndent(),
            ) as JsonArray,
        )
        assertEquals(listOf("2026-10-01", "2026-10-02"), list.map { it.date })
        // 同一日期保留先出现的那条
        assertEquals("rest", list[0].holiday)
        assertEquals("国庆节", list[0].holidayName)
        assertEquals("statutory", list[0].festivals.single().kind)
        assertTrue(CalendarDayInfo.listFromJson(null).isEmpty())
        assertTrue(CalendarDayInfo.listFromJson(JsonArray(emptyList())).isEmpty())
    }

    @Test
    fun dayInfoToJsonRoundTripsAndKeepsNulls() {
        val original = CalendarDayInfo(
            date = "2027-01-01",
            holiday = "rest",
            holidayName = "元旦",
            festivals = listOf(
                CalendarFestival("元旦", CALENDAR_FESTIVAL_STATUTORY),
                CalendarFestival("立春", CALENDAR_FESTIVAL_SOLAR_TERM),
            ),
        )
        val serialized = original.toJson()
        assertEquals("2027-01-01", serialized.calString("date"))
        assertEquals("rest", serialized.calString("holiday"))
        assertEquals("元旦", serialized.calString("holidayName"))
        assertEquals(2, (serialized["festivals"] as JsonArray).size)
        assertEquals(original, CalendarDayInfo.fromJson(serialized))

        val bare = CalendarDayInfo("2026-12-23")
        val bareJson = bare.toJson()
        assertTrue(bareJson.containsKey("holiday"))
        assertTrue(bareJson.containsKey("holidayName"))
        assertEquals(bare, CalendarDayInfo.fromJson(bareJson))
    }

    @Test
    fun calendarStateWithoutDaysIsBackwardCompatible() {
        // v1.3 旧缓存 / 旧主机：没有 days 字段 → 空列表，其它字段照旧
        val oldCache = """
            {
              "from": "2026-11-30",
              "to": "2027-01-03",
              "items": [
                { "id": "i1", "kind": "event", "title": "聚餐", "date": "2026-12-22", "startTime": "18:00" }
              ],
              "undated": [],
              "diaries": []
            }
        """.trimIndent()
        val state = CalendarState.fromJson(obj(oldCache))
        assertNotNull(state)
        state!!
        assertEquals("2026-11-30", state.from)
        assertEquals("2027-01-03", state.to)
        assertEquals(1, state.items.size)
        assertTrue(state.days.isEmpty())

        // 新 toJson 一定带 days（空数组），并能被 fromJson 原样读回
        val serialized = state.toJson()
        assertTrue(serialized.containsKey("days"))
        assertTrue((serialized["days"] as JsonArray).isEmpty())
        val back = CalendarState.fromJson(serialized)!!
        assertEquals(state, back)
        assertTrue(back.days.isEmpty())
    }

    @Test
    fun calendarStateParsesAndRoundTripsDays() {
        val state = CalendarState.fromJson(
            obj(
                """
                {
                  "from": "2026-12-01",
                  "to": "2026-12-31",
                  "items": [
                    { "id": "i1", "kind": "event", "title": "冬至聚餐", "date": "2026-12-22", "startTime": "18:00" }
                  ],
                  "undated": [],
                  "diaries": [],
                  "days": [
                    { "date": "2026-12-25", "holiday": "rest", "holidayName": "圣诞节", "festivals": [{ "name": "圣诞节", "kind": "gregorian" }] },
                    { "date": "2026-12-22", "festivals": [{ "name": "冬至", "kind": "solarTerm" }] },
                    { "date": "bad-date" }
                  ],
                  "someFutureField": { "ignored": true }
                }
                """.trimIndent(),
            ),
        )!!
        // 主机按日期升序返回；客户端解析时也排序并跳过坏条目
        assertEquals(listOf("2026-12-22", "2026-12-25"), state.days.map { it.date })
        assertEquals("冬至", state.days[0].festivals.single().name)
        assertEquals("solarTerm", state.days[0].festivals.single().kind)
        assertEquals("rest", state.days[1].holiday)
        assertEquals("圣诞节", state.days[1].holidayName)
        // 原有 items 不受影响
        assertEquals(1, state.items.size)
        assertEquals("冬至聚餐", state.items[0].title)

        // toJson → fromJson 往返保留 days
        val back = CalendarState.fromJson(state.toJson())!!
        assertEquals(state, back)
        assertEquals(state.days, back.days)

        // 缓存是把 toJson().toString() 存成字符串再解析：也必须还原 days
        val cachedElement = Json.parseToJsonElement(state.toJson().toString()).jsonObject
        val fromCache = CalendarState.fromJson(cachedElement)!!
        assertEquals(state.days, fromCache.days)
        assertEquals("2026-12-22", fromCache.days.first().date)
        assertFalse((fromCache.toJson()["days"] as JsonArray).isEmpty())
    }

    @Test
    fun calendarStateToleratesBadDaysField() {
        val stringDays = CalendarState.fromJson(
            obj("""{ "from": "2026-01-01", "to": "2026-01-31", "days": "oops" }"""),
        )!!
        assertTrue(stringDays.days.isEmpty())

        val mixedDays = CalendarState.fromJson(
            obj(
                """
                {
                  "from": "2026-01-01",
                  "to": "2026-01-31",
                  "days": [
                    { "date": "2026-01-01", "holiday": "rest", "holidayName": "元旦", "festivals": [{ "name": "元旦", "kind": "statutory" }] },
                    { "date": "bad" },
                    { "date": "2026-01-01", "holiday": "work", "holidayName": "重复" },
                    null
                  ]
                }
                """.trimIndent(),
            ),
        )!!
        assertEquals(1, mixedDays.days.size)
        assertEquals("rest", mixedDays.days[0].holiday)
        assertEquals("元旦", mixedDays.days[0].holidayName)
    }
}
