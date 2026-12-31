package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkCardModelsTest {
    private fun payload(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun parsesOrderedTextAndCards() {
        val segments = parseMessageSegments(
            payload(
                """
                {
                  "type": "text",
                  "text": "看这个 https://www.bilibili.com/video/BV1GJ411x7h7 笑死",
                  "segments": [
                    { "type": "text", "text": "看这个 " },
                    { "type": "link", "card": {
                      "url": "https://www.bilibili.com/video/BV1GJ411x7h7",
                      "domain": "bilibili.com",
                      "siteId": "bilibili",
                      "siteName": "哔哩哔哩",
                      "kind": "video",
                      "title": "【官方 MV】Never Gonna Give You Up - Rick Astley",
                      "description": "-",
                      "author": "索尼音乐中国",
                      "duration": "03:33",
                      "stats": ["▶ 1.1 亿", "弹幕 15.4 万"],
                      "imageMediaId": "img-1",
                      "faviconMediaId": null,
                      "avatarMediaId": null
                    } },
                    { "type": "text", "text": " 笑死" }
                  ]
                }
                """.trimIndent(),
            ),
        )
        assertNotNull(segments)
        val list = segments!!
        assertEquals(3, list.size)
        assertEquals("看这个 ", (list[0] as MessageSegment.Text).text)
        val card = (list[1] as MessageSegment.Link).card
        assertEquals("https://www.bilibili.com/video/BV1GJ411x7h7", card.url)
        assertEquals("bilibili.com", card.domain)
        assertEquals("bilibili", card.siteId)
        assertEquals("哔哩哔哩", card.siteName)
        assertEquals("video", card.kind)
        assertEquals("索尼音乐中国", card.author)
        assertEquals("03:33", card.duration)
        assertEquals(listOf("▶ 1.1 亿", "弹幕 15.4 万"), card.stats)
        assertEquals("img-1", card.imageMediaId)
        assertNull(card.faviconMediaId)
        assertNull(card.avatarMediaId)
        assertEquals(" 笑死", (list[2] as MessageSegment.Text).text)
    }

    @Test
    fun missingOptionalFieldsAreSafe() {
        val segments = parseMessageSegments(
            payload(
                """
                {
                  "segments": [
                    { "type": "link", "card": {
                      "url": "https://example.com/a",
                      "domain": "example.com",
                      "siteName": "Example",
                      "kind": "unknown-kind"
                    } },
                    { "type": "text", "text": "后面文字" }
                  ]
                }
                """.trimIndent(),
            ),
        )!!
        val card = (segments[0] as MessageSegment.Link).card
        assertEquals("web", card.kind)
        assertEquals("", card.title)
        assertEquals("", card.description)
        assertEquals("", card.author)
        assertEquals("", card.duration)
        assertTrue(card.stats.isEmpty())
        assertNull(card.siteId)
        assertNull(card.imageMediaId)
        assertEquals("后面文字", (segments[1] as MessageSegment.Text).text)
    }

    @Test
    fun invalidOrMissingCardsFallBackToPlainText() {
        assertNull(parseMessageSegments(payload("{\"type\":\"text\",\"text\":\"hello\"}")))
        assertNull(parseMessageSegments(payload("{\"segments\":[]}")))
        assertNull(
            parseMessageSegments(
                payload(
                    """
                    {"segments":[
                      {"type":"link","card":{"url":"javascript:alert(1)","domain":"x","siteName":"X","kind":"web"}},
                      {"type":"text","text":"https://example.com"}
                    ]}
                    """.trimIndent(),
                ),
            ),
        )
        // 坏分段跳过；只要还有一张好卡，其余分段照常保留
        val mixed = parseMessageSegments(
            payload(
                """
                {"segments":[
                  {"type":"text","text":"前"},
                  {"type":"link","card":{"url":"ftp://example.com/a","domain":"example.com","siteName":"E","kind":"web"}},
                  {"type":"link","card":{"url":"https://ok.example.com/a","domain":"ok.example.com","siteName":"OK","kind":"web"}},
                  {"type":"text","text":"后"}
                ]}
                """.trimIndent(),
            ),
        )!!
        assertEquals(3, mixed.size)
        assertEquals("https://ok.example.com/a", (mixed[1] as MessageSegment.Link).card.url)
        assertEquals("后", (mixed[2] as MessageSegment.Text).text)
    }

    @Test
    fun detectsUrlsForAckTimeout() {
        assertTrue(textMayContainLink("看这个 https://www.bilibili.com/video/BV1GJ411x7h7 笑死"))
        assertTrue(textMayContainLink("www.example.com/a"))
        assertTrue(textMayContainLink("bilibili.com/video/BV1GJ411x7h7"))
        assertTrue(textMayContainLink("https://example.com/千本桜.docx"))
        assertTrue(textMayContainLink("发我 a.example.com 的文件"))

        assertFalse(textMayContainLink("你好"))
        assertFalse(textMayContainLink("版本 v1.2.0 发布了"))
        assertFalse(textMayContainLink("价格 3.14 元"))
        assertFalse(textMayContainLink("邮箱 a@b.com 不是链接"))
        assertFalse(textMayContainLink("C:\\Users\\Alvin\\Desktop\\千本桜.docx"))
    }

    @Test
    fun linkRangesTrimTrailingPunctuationAndBuildHref() {
        val text = "看 https://example.com/a。 还有 bilibili.com/video/BV1 结束"
        val ranges = findLinkRanges(text)
        assertEquals(2, ranges.size)
        assertEquals("https://example.com/a", ranges[0].raw)
        assertEquals("https://example.com/a", ranges[0].href)
        assertEquals("bilibili.com/video/BV1", ranges[1].raw)
        assertEquals("https://bilibili.com/video/BV1", ranges[1].href)
        assertEquals(ranges[0].raw, text.substring(ranges[0].start, ranges[0].end))
        assertEquals(ranges[1].raw, text.substring(ranges[1].start, ranges[1].end))
        assertEquals("https://example.com/a", findLinkRanges("（https://example.com/a）").single().raw)
    }
}
