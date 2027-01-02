package com.whalechat.whalechat.ui

/** 界面主题：跟随系统（默认）/ 浅色 / 深色。 */
object ThemeMode {
    const val SYSTEM = "system"
    const val LIGHT = "light"
    const val DARK = "dark"

    val options: List<Pair<String, String>> = listOf(
        "跟随系统" to SYSTEM,
        "浅色" to LIGHT,
        "深色" to DARK,
    )

    fun normalize(value: String?): String = when (value) {
        DARK -> DARK
        LIGHT -> LIGHT
        else -> SYSTEM
    }

    fun isDark(value: String?, systemDark: Boolean): Boolean = when (normalize(value)) {
        DARK -> true
        LIGHT -> false
        else -> systemDark
    }
}
