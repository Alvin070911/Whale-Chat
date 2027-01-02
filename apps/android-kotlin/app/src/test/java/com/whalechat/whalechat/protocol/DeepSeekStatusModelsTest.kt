package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar

class DeepSeekStatusModelsTest {
    private fun obj(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun labelsMatchIssueContract() {
        assertEquals("运行正常", deepSeekStatusLabel("operational"))
        assertEquals("性能下降", deepSeekStatusLabel("degraded"))
        assertEquals("部分中断", deepSeekStatusLabel("partial_outage"))
        assertEquals("服务中断", deepSeekStatusLabel("full_outage"))
        assertEquals("维护中", deepSeekStatusLabel("maintenance"))
        assertEquals("状态未知", deepSeekStatusLabel("unknown"))
        assertEquals("状态未知", deepSeekStatusLabel(null))
        assertEquals("状态未知", deepSeekStatusLabel("something-new"))
    }

    @Test
    fun unknownStateNeverPretendsNormal() {
        assertEquals("unknown", deepSeekStatusState("weird"))
        assertEquals("unknown", deepSeekStatusState(null))
        assertEquals("operational", deepSeekStatusState("operational"))
        assertFalse(DeepSeekStatusInfo(state = "unknown").isNonNormal)
        assertFalse(DeepSeekStatusInfo(state = "operational").isNonNormal)
        assertTrue(DeepSeekStatusInfo(state = "degraded").isNonNormal)
        assertTrue(DeepSeekStatusInfo(state = "partial_outage").isNonNormal)
        assertTrue(DeepSeekStatusInfo(state = "full_outage").isNonNormal)
        assertTrue(DeepSeekStatusInfo(state = "maintenance").isNonNormal)
    }

    @Test
    fun toneColoursDifferByThemeAndState() {
        assertTrue(deepSeekToneArgb("operational", dark = true) != deepSeekToneArgb("operational", dark = false))
        assertTrue(deepSeekToneArgb("operational", true) != deepSeekToneArgb("full_outage", true))
        assertEquals(deepSeekToneArgb("unknown", true), deepSeekToneArgb("weird", true))
    }

    @Test
    fun parsesHostStatusPayload() {
        val info = parseDeepSeekStatus(
            obj(
                """
                {
                  "state": "degraded",
                  "reportedState": "degraded",
                  "checking": false,
                  "stale": false,
                  "checkedAt": 1800000000000,
                  "validatedAt": 1800000001000,
                  "error": null,
                  "page": {"name": "DeepSeek", "url": "https://status.deepseek.com"},
                  "ongoingIncidents": [
                    {
                      "id": "inc-1", "title": "API 性能下降", "phase": "investigating", "impact": "degraded",
                      "updatedAt": "2027-01-02T12:00:00Z", "startsAt": "", "url": "",
                      "lastUpdate": {"at": "2027-01-02T12:00:00Z", "message": "正在扩容"},
                      "affectedComponents": ["API 服务", ""]
                    },
                    {"id": "inc-2", "phase": "monitoring"}
                  ],
                  "inProgressMaintenances": [],
                  "scheduledMaintenances": []
                }
                """.trimIndent(),
            ),
        )
        assertNotNull(info)
        info!!
        assertEquals("degraded", info.state)
        assertEquals("degraded", info.reportedState)
        assertFalse(info.checking)
        assertFalse(info.stale)
        assertEquals(1800000000000L, info.checkedAt)
        assertEquals(1800000001000L, info.validatedAt)
        assertNull(info.error)
        assertEquals("DeepSeek", info.pageName)
        assertEquals(1, info.ongoingIncidents.size)
        val incident = info.ongoingIncidents[0]
        assertEquals("inc-1", incident.id)
        assertEquals("API 性能下降", incident.title)
        assertEquals("investigating", incident.phase)
        assertEquals("degraded", incident.impact)
        assertEquals("正在扩容", incident.lastUpdateMessage)
        assertEquals(listOf("API 服务"), incident.affectedComponents)
        assertTrue(info.shouldShowBanner)
        assertEquals("性能下降", info.label)
    }

    @Test
    fun parserFallsBackSafelyOnUnknownAndMissingFields() {
        assertNull(parseDeepSeekStatus(null))
        val empty = parseDeepSeekStatus(obj("{}"))
        assertNotNull(empty)
        assertEquals("unknown", empty!!.state)
        assertNull(empty.reportedState)
        assertFalse(empty.checking)
        assertFalse(empty.stale)
        assertNull(empty.checkedAt)
        assertNull(empty.validatedAt)
        assertEquals("DeepSeek", empty.pageName)
        assertTrue(empty.ongoingIncidents.isEmpty())
        assertFalse(empty.shouldShowBanner)

        val weird = parseDeepSeekStatus(obj("{\"state\":\"weird\",\"reportedState\":\"weird\"}"))!!
        assertEquals("unknown", weird.state)
        assertNull(weird.reportedState)
        val checking = parseDeepSeekStatus(obj("{\"state\":\"unknown\",\"checking\":true,\"checkedAt\":123}"))!!
        assertTrue(checking.checking)
        assertEquals(123L, checking.checkedAt)
    }

    @Test
    fun badgeLabelIsHonestAboutLoadingRefreshingAndFailure() {
        assertEquals("状态检查中…", deepSeekBadgeLabel(DeepSeekStatusInfo(), refreshing = false))
        val loading = DeepSeekStatusInfo(state = "unknown", checking = true, checkedAt = 1L)
        assertEquals("状态检查中…", deepSeekBadgeLabel(loading, refreshing = false))
        val failed = DeepSeekStatusInfo(state = "unknown", checking = false, checkedAt = 1L, error = "DeepSeek 状态请求超时（10 秒）")
        assertEquals("状态未知", deepSeekBadgeLabel(failed, refreshing = false))
        assertEquals("刷新中…", deepSeekBadgeLabel(DeepSeekStatusInfo(state = "degraded"), refreshing = true))
        // 已有缓存时后台轮询不把“运行正常”换成“状态检查中…”
        assertEquals("运行正常", deepSeekBadgeLabel(DeepSeekStatusInfo(state = "operational", checking = true, validatedAt = 5L), refreshing = false))
        val title = deepSeekBadgeTitle(failed, refreshing = false)
        assertTrue(title.contains("DeepSeek 服务状态：状态未知"))
        assertTrue(title.contains("超时"))
        assertTrue(title.contains("点击查看官方状态页"))
        val stale = DeepSeekStatusInfo(state = "unknown", stale = true, validatedAt = 5L, reportedState = "full_outage")
        assertTrue(deepSeekBadgeTitle(stale, false).contains("状态已过期"))
    }

    @Test
    fun bannerOnlyForNonNormalOrOngoingEvents() {
        assertFalse(DeepSeekStatusInfo(state = "operational").shouldShowBanner)
        assertTrue(DeepSeekStatusInfo(state = "degraded").shouldShowBanner)
        assertTrue(DeepSeekStatusInfo(state = "partial_outage").shouldShowBanner)
        assertTrue(DeepSeekStatusInfo(state = "full_outage").shouldShowBanner)
        assertTrue(DeepSeekStatusInfo(state = "maintenance").shouldShowBanner)
        // unknown（失败/过期）只显示徽标“状态未知”，绝不显示误导性故障公告
        assertFalse(DeepSeekStatusInfo(state = "unknown").shouldShowBanner)
        assertFalse(DeepSeekStatusInfo(state = "unknown", stale = true, reportedState = "full_outage").shouldShowBanner)
        assertNull(deepSeekAnnouncement(DeepSeekStatusInfo(state = "unknown", stale = true, reportedState = "full_outage")))
        // overall 仍写 operational 但有进行中故障：仍提示
        val event = DeepSeekStatusEvent(id = "i1", title = "API 异常", phase = "investigating", impact = "degraded")
        assertTrue(DeepSeekStatusInfo(state = "operational", ongoingIncidents = listOf(event)).shouldShowBanner)
        // 仅计划维护不算异常
        assertFalse(DeepSeekStatusInfo(state = "operational", scheduledMaintenances = listOf(event)).shouldShowBanner)
        assertNull(deepSeekAnnouncement(DeepSeekStatusInfo(state = "operational", scheduledMaintenances = listOf(event))))
    }

    @Test
    fun announcementUsesEventTitleAndFallsBackToStateLabel() {
        val ts = Calendar.getInstance().apply {
            set(2027, 0, 2, 23, 50, 0)
            set(Calendar.MILLISECOND, 0)
        }.timeInMillis
        val event = DeepSeekStatusEvent(
            id = "i1",
            title = "DeepSeek API 性能下降",
            phase = "investigating",
            impact = "degraded",
            lastUpdateMessage = "正在扩容",
            affectedComponents = listOf("API 服务", "搜索服务", "文件上传"),
        )
        val announcement = deepSeekAnnouncement(
            DeepSeekStatusInfo(
                state = "degraded",
                reportedState = "degraded",
                validatedAt = ts,
                ongoingIncidents = listOf(event),
            ),
        )
        assertNotNull(announcement)
        announcement!!
        assertEquals("DeepSeek API 性能下降", announcement.title)
        assertEquals("degraded", announcement.state)
        assertTrue(announcement.detail.contains("性能下降"))
        assertTrue(announcement.detail.contains("正在扩容"))
        assertTrue(announcement.detail.contains("更新于 23:50"))

        val degraded = deepSeekAnnouncement(DeepSeekStatusInfo(state = "degraded", reportedState = "degraded"))!!
        assertEquals("DeepSeek 服务状态：性能下降", degraded.title)
        assertTrue(degraded.detail.contains("更新于 ") || degraded.detail.isEmpty())

        val maintenance = deepSeekAnnouncement(
            DeepSeekStatusInfo(
                state = "maintenance",
                reportedState = "maintenance",
                inProgressMaintenances = listOf(
                    DeepSeekStatusEvent(
                        id = "m1",
                        title = "数据库升级维护",
                        phase = "in_progress",
                        affectedComponents = listOf("对话服务"),
                    ),
                ),
            ),
        )!!
        assertEquals("数据库升级维护", maintenance.title)
        assertTrue(maintenance.detail.contains("维护中"))
        assertTrue(maintenance.detail.contains("影响：对话服务"))
    }

    @Test
    fun clockFormattingUsesLocalTime() {
        val ts = Calendar.getInstance().apply {
            set(2027, 0, 2, 9, 5, 0)
            set(Calendar.MILLISECOND, 0)
        }.timeInMillis
        assertEquals("09:05", formatDeepSeekClock(ts))
        assertTrue(formatDeepSeekClock(null).isEmpty())
    }
}
