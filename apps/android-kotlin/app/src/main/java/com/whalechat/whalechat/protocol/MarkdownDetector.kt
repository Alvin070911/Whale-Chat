package com.whalechat.whalechat.protocol

/**
 * 保守的 Markdown 自动识别：与桌面端 / 主机 / DSH 插件共用同一套规则与测试向量
 * （apps/android-kotlin/app/src/test/resources/markdown-detection-vectors.json）。
 *
 * - 块级信号：围栏代码块、GFM 表格、ATX/Setext 标题、引用、水平线、至少两条列表项；
 * - 行内信号：加粗、行内代码、Markdown 链接/图片、删除线、尖括号自动链接，需要 ≥2 个。
 * 单个 *动作*、单条普通短横线、数学式、裸 URL 都不触发。
 */
fun looksLikeMarkdown(raw: String): Boolean {
    val text = raw.replace("\r\n", "\n").replace('\r', '\n')
    if (text.isBlank()) return false
    val lines = text.split("\n")

    // 先把围栏代码块摘出去：围栏本身就是强信号；块内 # / | / ** 不重复参与判断。
    val visible = ArrayList<String>()
    var inFence = false
    var fenceChar = '`'
    var hasFence = false
    for (line in lines) {
        if (!inFence) {
            val open = Regex("^ {0,3}(`{3,}|~{3,})").find(line)
            if (open != null) {
                inFence = true
                fenceChar = open.groupValues[1].first()
                hasFence = true
                visible.add("")
                continue
            }
            visible.add(line)
        } else {
            val close = if (fenceChar == '`') Regex("^ {0,3}`{3,}[ \\t]*$") else Regex("^ {0,3}~{3,}[ \\t]*$")
            if (close.matches(line)) inFence = false
            visible.add("")
        }
    }
    if (hasFence) return true

    fun splitRow(line: String): List<String> {
        var value = line.trim()
        if (value.startsWith("|")) value = value.substring(1)
        if (value.endsWith("|")) value = value.dropLast(1)
        return value.split("|").map { it.trim() }
    }

    fun isTableDelimiter(line: String): Boolean {
        if (!line.contains("|") || !line.contains("-")) return false
        val cells = splitRow(line)
        return cells.isNotEmpty() && cells.all { Regex("^:?-+:?$").matches(it) }
    }

    // GFM 表格：表头行含 |，下一行是分隔行（:?-+:? 用 | 分隔），列数一致。
    for (index in 0 until visible.size - 1) {
        val header = visible[index]
        val delimiter = visible[index + 1]
        if (!header.contains("|") || !isTableDelimiter(delimiter)) continue
        if (splitRow(header).size == splitRow(delimiter).size) return true
    }

    // 单行块级信号：ATX 标题、引用、水平线。
    for (line in visible) {
        if (Regex("^ {0,3}#{1,6}[ \\t]+\\S").containsMatchIn(line)) return true
        if (Regex("^ {0,3}>[ \\t]?\\S").containsMatchIn(line)) return true
        if (Regex("^ {0,3}([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$").matches(line)) return true
    }
    // Setext 标题（=== 或 -- 紧跟在文字行后）。
    for (index in 0 until visible.size - 1) {
        if (visible[index].isBlank()) continue
        if (Regex("^ {0,3}={2,}[ \\t]*$").matches(visible[index + 1])) return true
        if (Regex("^ {0,3}-{2,}[ \\t]*$").matches(visible[index + 1])) return true
    }
    // 列表：至少两条列表项才算信号（单条「- 普通短横线」不触发）。
    var listItems = 0
    for (line in visible) {
        if (Regex("^ {0,3}(?:[-*+]|\\d{1,3}[.)])[ \\t]+\\S").containsMatchIn(line)) listItems += 1
    }
    if (listItems >= 2) return true

    // 行内信号：去掉行内代码后再找其余标记，避免代码内容重复计数。
    val joined = visible.joinToString("\n")
    var evidence = 0
    val withoutCode = Regex("(?:`{2}[^`\\n]+`{2}|`[^`\\n]+`)").replace(joined) {
        evidence += 1
        " "
    }
    fun count(pattern: Regex) {
        evidence += pattern.findAll(withoutCode).count()
    }
    count(Regex("\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__"))
    count(Regex("!?\\[[^\\]\\n]+\\]\\((?:https?://|mailto:)[^)\\s]+\\)"))
    count(Regex("~~[^~\\n]+~~"))
    count(Regex("<https?://[^>\\s]+>"))
    return evidence >= 2
}
