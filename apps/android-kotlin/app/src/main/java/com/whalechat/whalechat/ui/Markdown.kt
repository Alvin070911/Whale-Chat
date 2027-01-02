package com.whalechat.whalechat.ui

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 零依赖轻量 Markdown：只覆盖聊天里常用的 GFM 子集。
 * 支持：标题、段落、粗体/斜体/删除线/行内代码、围栏代码块、引用、有序/无序/任务列表、
 * GFM 表格、http(s) 链接、水平线。原始 HTML 一律当普通文字；图片不加载，只显示占位/链接。
 * 与桌面端 react-markdown + remark-gfm 的行为保持大致一致；检测器规则与桌面/主机/插件共用向量。
 */

internal enum class MarkdownTableAlign { LEFT, CENTER, RIGHT }

internal sealed interface MarkdownBlock {
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class Paragraph(val text: String) : MarkdownBlock
    data class CodeFence(val code: String, val language: String) : MarkdownBlock
    data class Quote(val blocks: List<MarkdownBlock>) : MarkdownBlock
    data class ListBlock(val ordered: Boolean, val items: List<String>) : MarkdownBlock
    data class Table(
        val header: List<String>,
        val aligns: List<MarkdownTableAlign?>,
        val rows: List<List<String>>,
    ) : MarkdownBlock
    data object Rule : MarkdownBlock
}

private val FENCE_OPEN = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")
private val ATX_HEADING = Regex("^ {0,3}(#{1,6})[ \\t]+(.+?)[ \\t]*#*[ \\t]*$")
private val HR_LINE = Regex("^ {0,3}([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$")
private val QUOTE_LINE = Regex("^ {0,3}>")
private val LIST_ITEM = Regex("^ {0,3}([-*+]|\\d{1,3}[.)])[ \\t]+(.*)$")
private val SETEXT_UNDERLINE = Regex("^ {0,3}(=+|-+)[ \\t]*$")
private val TASK_ITEM = Regex("^\\[([ xX])\\]\\s+(.*)$")

private fun splitTableRow(line: String): List<String> {
    var value = line.trim()
    if (value.startsWith("|")) value = value.substring(1)
    if (value.endsWith("|")) value = value.dropLast(1)
    return value.split("|").map { it.trim() }
}

private fun isTableDelimiterLine(line: String): Boolean {
    if (!line.contains("|") || !line.contains("-")) return false
    val cells = splitTableRow(line)
    return cells.isNotEmpty() && cells.all { Regex("^:?-+:?$").matches(it) }
}

private fun startsBlockAt(lines: List<String>, index: Int): Boolean {
    val line = lines[index]
    if (FENCE_OPEN.containsMatchIn(line)) return true
    if (ATX_HEADING.containsMatchIn(line)) return true
    if (HR_LINE.matches(line)) return true
    if (QUOTE_LINE.containsMatchIn(line)) return true
    if (LIST_ITEM.containsMatchIn(line)) return true
    if (line.contains("|") && index + 1 < lines.size && isTableDelimiterLine(lines[index + 1])) return true
    if (index + 1 < lines.size && SETEXT_UNDERLINE.matches(lines[index + 1])) return true
    return false
}

/** 把 Markdown 原文切成块级 AST；纯函数，便于单测。 */
internal fun parseMarkdownBlocks(raw: String): List<MarkdownBlock> {
    val lines = raw.replace("\r\n", "\n").replace('\r', '\n').split("\n")
    val blocks = mutableListOf<MarkdownBlock>()
    var index = 0
    while (index < lines.size) {
        val line = lines[index]
        if (line.isBlank()) {
            index += 1
            continue
        }

        // 围栏代码块：保留内部所有内容，不解析 Markdown。
        val fence = FENCE_OPEN.find(line)
        if (fence != null) {
            val marker = fence.groupValues[1].take(1)
            val language = fence.groupValues[2].trim()
            val code = mutableListOf<String>()
            index += 1
            val close = if (marker == "`") Regex("^ {0,3}`{3,}[ \\t]*$") else Regex("^ {0,3}~{3,}[ \\t]*$")
            while (index < lines.size) {
                if (close.matches(lines[index])) {
                    index += 1
                    break
                }
                code += lines[index]
                index += 1
            }
            blocks += MarkdownBlock.CodeFence(code.joinToString("\n"), language)
            continue
        }

        val heading = ATX_HEADING.find(line)
        if (heading != null) {
            blocks += MarkdownBlock.Heading(heading.groupValues[1].length, heading.groupValues[2].trim())
            index += 1
            continue
        }

        if (HR_LINE.matches(line)) {
            blocks += MarkdownBlock.Rule
            index += 1
            continue
        }

        // Setext 标题：文字行 + === / ---（--- 在上一行已按水平线处理）。
        if (index + 1 < lines.size && SETEXT_UNDERLINE.matches(lines[index + 1])) {
            val level = if (lines[index + 1].trim().startsWith("=")) 1 else 2
            blocks += MarkdownBlock.Heading(level, line.trim())
            index += 2
            continue
        }

        // GFM 表格：表头行 + 分隔行 + 若干数据行。
        if (line.contains("|") && index + 1 < lines.size && isTableDelimiterLine(lines[index + 1])) {
            val header = splitTableRow(line)
            val delimiter = splitTableRow(lines[index + 1])
            if (header.isNotEmpty() && header.size == delimiter.size) {
                val aligns = delimiter.map { cell ->
                    val left = cell.startsWith(":")
                    val right = cell.endsWith(":")
                    when {
                        left && right -> MarkdownTableAlign.CENTER
                        right -> MarkdownTableAlign.RIGHT
                        left -> MarkdownTableAlign.LEFT
                        else -> null
                    }
                }
                index += 2
                val rows = mutableListOf<List<String>>()
                while (index < lines.size && lines[index].isNotBlank() && lines[index].contains("|")) {
                    val cells = splitTableRow(lines[index]).toMutableList()
                    while (cells.size < header.size) cells.add("")
                    rows += cells.take(header.size)
                    index += 1
                }
                blocks += MarkdownBlock.Table(header, aligns, rows)
                continue
            }
        }

        // 引用：去掉每行 > 前缀后递归解析内部块。
        if (QUOTE_LINE.containsMatchIn(line)) {
            val quoteLines = mutableListOf<String>()
            val prefix = Regex("^ {0,3}>[ \\t]?")
            while (index < lines.size && QUOTE_LINE.containsMatchIn(lines[index])) {
                quoteLines += prefix.replaceFirst(lines[index], "")
                index += 1
            }
            blocks += MarkdownBlock.Quote(parseMarkdownBlocks(quoteLines.joinToString("\n")))
            continue
        }

        // 列表：连续同类型列表项归为一组；支持 - [ ] / - [x] 任务项。
        val firstItem = LIST_ITEM.find(line)
        if (firstItem != null) {
            val ordered = firstItem.groupValues[1].first().isDigit()
            val items = mutableListOf<String>()
            while (index < lines.size) {
                val item = LIST_ITEM.find(lines[index]) ?: break
                val itemOrdered = item.groupValues[1].first().isDigit()
                if (items.isNotEmpty() && itemOrdered != ordered) break
                items += item.groupValues[2].trim()
                index += 1
            }
            blocks += MarkdownBlock.ListBlock(ordered, items)
            continue
        }

        // 段落：连续非空、且下一行不是新块起始。普通换行保留为换行（聊天场景更自然）。
        val paragraph = mutableListOf<String>()
        while (index < lines.size && lines[index].isNotBlank()) {
            if (paragraph.isNotEmpty() && startsBlockAt(lines, index)) break
            paragraph += lines[index].trim()
            index += 1
        }
        blocks += MarkdownBlock.Paragraph(paragraph.joinToString("\n"))
    }
    return blocks
}

private fun isHttpUrl(url: String): Boolean {
    val target = url.trim()
    return target.startsWith("http://", ignoreCase = true) || target.startsWith("https://", ignoreCase = true)
}

private data class ParsedLink(val label: String, val url: String, val end: Int)

/** 从 start 的 [ 开始解析 [label](url)；图片从 ! 后的 [ 调用。 */
private fun parseLinkAt(text: String, start: Int): ParsedLink? {
    if (text.getOrNull(start) != '[') return null
    var close = -1
    var j = start + 1
    var depth = 0
    while (j < text.length) {
        val c = text[j]
        if (c == '\\') {
            j += 2
            continue
        }
        if (c == '[') {
            depth += 1
        } else if (c == ']') {
            if (depth == 0) {
                close = j
                break
            }
            depth -= 1
        }
        j += 1
    }
    if (close < 0 || close + 1 >= text.length || text[close + 1] != '(') return null
    var end = -1
    var k = close + 2
    var paren = 0
    while (k < text.length) {
        val c = text[k]
        if (c == '\\') {
            k += 2
            continue
        }
        if (c == '(') {
            paren += 1
        } else if (c == ')') {
            if (paren == 0) {
                end = k
                break
            }
            paren -= 1
        }
        k += 1
    }
    if (end < 0) return null
    val label = text.substring(start + 1, close)
    val rawUrl = text.substring(close + 2, end).trim()
    val url = rawUrl.substringBefore(' ').trim().trim('<', '>')
    if (url.isBlank()) return null
    return ParsedLink(label, url, end + 1)
}

private fun runLength(text: String, start: Int, ch: Char): Int {
    var end = start
    while (end < text.length && text[end] == ch) end += 1
    return end - start
}

private fun findClosingRun(text: String, from: Int, ch: Char, count: Int): Int {
    var i = from
    while (i < text.length) {
        if (text[i] == '\\') {
            i += 2
            continue
        }
        if (text[i] == ch && runLength(text, i, ch) == count) return i
        i += 1
    }
    return -1
}

/** 行内 Markdown：粗体（双星号或双下划线）、斜体（单星号）、删除线、行内代码、[文字](http(s))、![alt](url)、<http(s)>。 */
internal fun markdownInline(
    source: String,
    ink: Color,
    onOpenLink: ((String) -> Unit)? = null,
): AnnotatedString {
    val builder = AnnotatedString.Builder()
    builder.appendMarkdownInline(source, ink, onOpenLink)
    return builder.toAnnotatedString()
}

private fun AnnotatedString.Builder.appendMarkdownInline(
    text: String,
    ink: Color,
    onOpenLink: ((String) -> Unit)?,
) {
    fun link(label: String, url: String, image: Boolean) {
        val opener = onOpenLink
        if (image) append("图片：")
        if (opener != null && isHttpUrl(url)) {
            val listener = LinkInteractionListener { opener(url) }
            withLink(
                LinkAnnotation.Url(
                    url = url.trim(),
                    styles = TextLinkStyles(style = SpanStyle(color = ink, textDecoration = TextDecoration.Underline)),
                    linkInteractionListener = listener,
                ),
            ) {
                if (image) append(label.ifBlank { "图片" }) else appendMarkdownInline(label, ink, onOpenLink)
            }
        } else {
            if (image) append(label.ifBlank { "图片" }) else appendMarkdownInline(label, ink, onOpenLink)
        }
    }

    var i = 0
    while (i < text.length) {
        val ch = text[i]
        // 反斜杠转义
        if (ch == '\\' && i + 1 < text.length) {
            append(text[i + 1])
            i += 2
            continue
        }
        // 行内代码：内部不再解析，原样显示。
        if (ch == '`') {
            val ticks = runLength(text, i, '`')
            if (ticks <= 2) {
                val close = findClosingRun(text, i + ticks, '`', ticks)
                if (close >= 0) {
                    val code = text.substring(i + ticks, close).trim()
                    withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = ink.copy(alpha = 0.12f))) {
                        append(code)
                    }
                    i = close + ticks
                    continue
                }
            }
        }
        // 图片 ![alt](url)：不加载图片，显示占位/链接。
        if (ch == '!' && i + 1 < text.length && text[i + 1] == '[') {
            val parsed = parseLinkAt(text, i + 1)
            if (parsed != null) {
                link(parsed.label.ifBlank { "图片" }, parsed.url, image = true)
                i = parsed.end
                continue
            }
        }
        // 链接 [label](url)：只给 http(s) 加可点击链接，其他协议只显示文字。
        if (ch == '[') {
            val parsed = parseLinkAt(text, i)
            if (parsed != null) {
                link(parsed.label, parsed.url, image = false)
                i = parsed.end
                continue
            }
        }
        // 尖括号自动链接 <https://...>
        if (ch == '<') {
            val end = text.indexOf('>', i + 1)
            if (end > i) {
                val url = text.substring(i + 1, end).trim()
                if (isHttpUrl(url) && onOpenLink != null) {
                    link(url, url, image = false)
                    i = end + 1
                    continue
                }
            }
        }
        // 粗体 ** / __（先于斜体判断）
        if ((ch == '*' && i + 1 < text.length && text[i + 1] == '*') ||
            (ch == '_' && i + 1 < text.length && text[i + 1] == '_')
        ) {
            val marker = if (ch == '*') "**" else "__"
            val close = text.indexOf(marker, i + 2)
            if (close > i + 2) {
                val inner = text.substring(i + 2, close)
                if (inner.isNotBlank()) {
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                        appendMarkdownInline(inner, ink, onOpenLink)
                    }
                    i = close + 2
                    continue
                }
            }
        }
        // 删除线 ~~
        if (ch == '~' && i + 1 < text.length && text[i + 1] == '~') {
            val close = text.indexOf("~~", i + 2)
            if (close > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    appendMarkdownInline(text.substring(i + 2, close), ink, onOpenLink)
                }
                i = close + 2
                continue
            }
        }
        // 斜体 *text*：支持 *，不支持 _（避免误伤 snake_case 之类的普通文本）。
        if (ch == '*' && i + 1 < text.length && !text[i + 1].isWhitespace()) {
            var j = i + 1
            var found = -1
            while (j < text.length) {
                if (text[j] == '\\') {
                    j += 2
                    continue
                }
                if (text[j] == '*') {
                    if (j + 1 < text.length && text[j + 1] == '*') {
                        j += 2
                        continue
                    }
                    found = j
                    break
                }
                j += 1
            }
            if (found > i + 1) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    appendMarkdownInline(text.substring(i + 1, found), ink, onOpenLink)
                }
                i = found + 1
                continue
            }
        }
        append(ch)
        i += 1
    }
}

/** 气泡里的 Markdown 内容：包一层 SelectionContainer，文字可长按选择/复制。 */
@Composable
internal fun MarkdownBubble(
    text: String,
    ink: Color,
    scale: Float,
    selectable: Boolean = true,
) {
    val context = LocalContext.current
    val blocks = remember(text) { parseMarkdownBlocks(text) }
    val content: @Composable () -> Unit = {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            blocks.forEach { block -> MarkdownBlockView(block, ink, scale, context) }
        }
    }
    if (selectable) {
        SelectionContainer { content() }
    } else {
        content()
    }
}

@Composable
private fun MarkdownBlockView(block: MarkdownBlock, ink: Color, scale: Float, context: Context) {
    val base = 14f * scale
    val lineHeight = 21f * scale
    when (block) {
        is MarkdownBlock.Heading -> {
            val factor = when (block.level) {
                1 -> 1.24f
                2 -> 1.18f
                3 -> 1.12f
                else -> 1.06f
            }
            Text(
                text = markdownInline(block.text, ink) { openLink(context, it) },
                color = ink,
                fontSize = (base * factor).sp,
                lineHeight = (base * factor * 1.4f).sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(top = if (block.level <= 2) 2.dp else 0.dp),
            )
        }
        is MarkdownBlock.Paragraph -> {
            Text(
                text = markdownInline(block.text, ink) { openLink(context, it) },
                color = ink,
                fontSize = base.sp,
                lineHeight = lineHeight.sp,
            )
        }
        is MarkdownBlock.CodeFence -> {
            Box(
                modifier = Modifier
                    .horizontalScroll(rememberScrollState())
                    .clip(RoundedCornerShape(8.dp))
                    .background(ink.copy(alpha = 0.10f))
                    .padding(horizontal = 9.dp, vertical = 7.dp),
            ) {
                Text(
                    text = block.code,
                    color = ink,
                    fontFamily = FontFamily.Monospace,
                    fontSize = (12.5f * scale).sp,
                    lineHeight = (18f * scale).sp,
                    softWrap = false,
                )
            }
        }
        is MarkdownBlock.Quote -> {
            Row(modifier = Modifier.height(IntrinsicSize.Min)) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .clip(RoundedCornerShape(2.dp))
                        .background(ink.copy(alpha = 0.30f)),
                )
                Spacer(Modifier.width(8.dp))
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    block.blocks.forEach { inner -> MarkdownBlockView(inner, ink.copy(alpha = 0.88f), scale, context) }
                }
            }
        }
        is MarkdownBlock.ListBlock -> {
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                block.items.forEachIndexed { itemIndex, raw ->
                    val task = TASK_ITEM.matchEntire(raw.trim())
                    val marker: String
                    val content: String
                    if (task != null) {
                        marker = if (task.groupValues[1].trim().equals("x", ignoreCase = true)) "☑" else "☐"
                        content = task.groupValues[2].trim()
                    } else {
                        marker = if (block.ordered) "${itemIndex + 1}." else "•"
                        content = raw
                    }
                    Row(verticalAlignment = Alignment.Top) {
                        Text(
                            text = marker,
                            color = ink.copy(alpha = 0.82f),
                            fontSize = base.sp,
                            lineHeight = lineHeight.sp,
                            modifier = Modifier.widthIn(min = 18.dp).padding(end = 5.dp),
                        )
                        Text(
                            text = markdownInline(content, ink) { openLink(context, it) },
                            color = ink,
                            fontSize = base.sp,
                            lineHeight = lineHeight.sp,
                        )
                    }
                }
            }
        }
        is MarkdownBlock.Table -> MarkdownTableView(block, ink, scale, context)
        MarkdownBlock.Rule -> {
            Box(Modifier.fillMaxWidth().height(1.dp).background(ink.copy(alpha = 0.22f)))
        }
    }
}

@Composable
private fun MarkdownTableView(table: MarkdownBlock.Table, ink: Color, scale: Float, context: Context) {
    val fontSize = 14f * scale * 0.92f
    val border = ink.copy(alpha = 0.20f)
    val columns = table.header.size.coerceAtLeast(1)
    // 1~2 列用固定宽度贴合气泡；3 列以上横向滚动，避免把气泡撑破。
    val cellWidth: Dp = when (columns) {
        1 -> 220.dp
        2 -> 128.dp
        else -> 96.dp
    }
    val shape = RoundedCornerShape(8.dp)
    Box(modifier = Modifier.horizontalScroll(rememberScrollState())) {
        Column(
            modifier = Modifier
                .width(cellWidth * columns)
                .clip(shape)
                .border(1.dp, border, shape),
        ) {
            MarkdownTableRow(table.header, table.aligns, header = true, ink = ink, fontSize = fontSize, cellWidth = cellWidth, context = context)
            table.rows.forEach { row ->
                Box(Modifier.fillMaxWidth().height(1.dp).background(border))
                MarkdownTableRow(row, table.aligns, header = false, ink = ink, fontSize = fontSize, cellWidth = cellWidth, context = context)
            }
        }
    }
}

@Composable
private fun MarkdownTableRow(
    cells: List<String>,
    aligns: List<MarkdownTableAlign?>,
    header: Boolean,
    ink: Color,
    fontSize: Float,
    cellWidth: Dp,
    context: Context,
) {
    Row(modifier = Modifier.width(cellWidth * cells.size)) {
        cells.forEachIndexed { index, cell ->
            val textAlign = when (aligns.getOrNull(index)) {
                MarkdownTableAlign.CENTER -> TextAlign.Center
                MarkdownTableAlign.RIGHT -> TextAlign.End
                else -> TextAlign.Start
            }
            Text(
                text = markdownInline(cell, ink) { openLink(context, it) },
                color = ink,
                fontSize = fontSize.sp,
                lineHeight = (fontSize * 1.5f).sp,
                fontWeight = if (header) FontWeight.Bold else FontWeight.Normal,
                textAlign = textAlign,
                modifier = Modifier
                    .width(cellWidth)
                    .background(if (header) ink.copy(alpha = 0.08f) else Color.Transparent)
                    .padding(horizontal = 7.dp, vertical = 5.dp),
            )
        }
    }
}
