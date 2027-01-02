package com.whalechat.whalechat.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 轻量 Markdown 解析器（零依赖）纯函数测试。 */
class MarkdownParserTest {
    @Test
    fun parsesHeadingParagraphAndRule() {
        val blocks = parseMarkdownBlocks("# 标题\n\n第一行\n第二行\n\n---")
        assertEquals(3, blocks.size)
        assertEquals(MarkdownBlock.Heading(1, "标题"), blocks[0])
        assertEquals(MarkdownBlock.Paragraph("第一行\n第二行"), blocks[1])
        assertEquals(MarkdownBlock.Rule, blocks[2])
    }

    @Test
    fun parsesFencedCodeWithoutParsingInside() {
        val blocks = parseMarkdownBlocks("前文\n```js\n**不是粗体**\n# 不是标题\n```\n后文")
        assertEquals(3, blocks.size)
        assertEquals(MarkdownBlock.Paragraph("前文"), blocks[0])
        assertEquals(MarkdownBlock.CodeFence("**不是粗体**\n# 不是标题", "js"), blocks[1])
        assertEquals(MarkdownBlock.Paragraph("后文"), blocks[2])
    }

    @Test
    fun parsesListsAndTaskItems() {
        val blocks = parseMarkdownBlocks("- 一\n- [x] 完成\n- [ ] 未完成\n\n1. 甲\n2. 乙")
        assertEquals(2, blocks.size)
        val bullets = blocks[0] as MarkdownBlock.ListBlock
        assertEquals(false, bullets.ordered)
        assertEquals(listOf("一", "[x] 完成", "[ ] 未完成"), bullets.items)
        val numbers = blocks[1] as MarkdownBlock.ListBlock
        assertEquals(true, numbers.ordered)
        assertEquals(listOf("甲", "乙"), numbers.items)
    }

    @Test
    fun parsesQuoteRecursively() {
        val blocks = parseMarkdownBlocks("> 引用一\n> **引用二**")
        assertEquals(1, blocks.size)
        val quote = blocks[0] as MarkdownBlock.Quote
        assertEquals(1, quote.blocks.size)
        assertEquals(MarkdownBlock.Paragraph("引用一\n**引用二**"), quote.blocks[0])
    }

    @Test
    fun parsesTableWithAlignmentsAndPadsRows() {
        val blocks = parseMarkdownBlocks("| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| a | b | c |\n| d |")
        assertEquals(1, blocks.size)
        val table = blocks[0] as MarkdownBlock.Table
        assertEquals(listOf("左", "中", "右"), table.header)
        assertEquals(listOf(MarkdownTableAlign.LEFT, MarkdownTableAlign.CENTER, MarkdownTableAlign.RIGHT), table.aligns)
        assertEquals(listOf(listOf("a", "b", "c"), listOf("d", "", "")), table.rows)
    }

    @Test
    fun inlineStylesBoldCodeStrikeItalic() {
        val annotated = markdownInline("**重点** 和 `code` 和 ~~旧~~ 和 *斜体*", Color.White)
        assertEquals("重点 和 code 和 旧 和 斜体", annotated.text)
        assertTrue(annotated.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(annotated.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })
        assertTrue(annotated.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough })
        assertTrue(annotated.spanStyles.any { it.item.fontStyle == FontStyle.Italic })
    }

    @Test
    fun linksOnlyHttpAndImagesStayPlaceholders() {
        val link = markdownInline("看 [示例](https://example.com/a) 和 [危险](javascript:alert(1))", Color.White)
        assertEquals("看 示例 和 危险", link.text)
        val image = markdownInline("![示例图](https://example.com/a.png)", Color.White)
        assertEquals("图片：示例图", image.text)
        val escaped = markdownInline("\\*不是斜体\\* 和 2*3*4", Color.White)
        // 转义星号保留；未转义的 2*3*4 按 Markdown 斜体处理（星号不显示）。
        assertEquals("*不是斜体* 和 234", escaped.text)
    }
}
