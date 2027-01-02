package com.whalechat.whalechat.ui

import android.content.Context
import android.content.res.Configuration
import com.whalechat.whalechat.data.AppPrefs
import com.whalechat.whalechat.data.MessageStore
import com.whalechat.whalechat.net.WhaleClient
import kotlinx.coroutines.flow.MutableStateFlow

/** 进程内单例：偏好、数据库、连接。 */
object Whale {
    lateinit var prefs: AppPrefs
        private set
    lateinit var store: MessageStore
        private set
    lateinit var client: WhaleClient
        private set

    /** 截图辅助：whale://shot/space 这类链接用来直接落到指定页面。 */
    val shotPage = MutableStateFlow<String?>(null)

    /** 日历定位：通知点击 / whale://shot/calendar?date=YYYY-MM-DD 让日历页跳到某一天；消费后清空。 */
    val calendarTargetDate = MutableStateFlow<String?>(null)

    /** 从链接（whale://pair?...）进来的待配对信息。 */
    val pendingPair = MutableStateFlow<String?>(null)

    /** 主题：深色开关 + 强调色。用 Compose 状态，改了立刻重绘。 */
    val darkState = androidx.compose.runtime.mutableStateOf(false)
    /** 当前选择的主题模式（system/light/dark），供设置界面高亮。 */
    val themeMode = androidx.compose.runtime.mutableStateOf(ThemeMode.SYSTEM)
    private var appContext: Context? = null
    /** 装扮：气泡圆角 / 头像光环 */
    val bubbleState = androidx.compose.runtime.mutableStateOf(14)
    val ringState = androidx.compose.runtime.mutableStateOf(false)
    val accentState = androidx.compose.runtime.mutableStateOf(BiliPink)

    /** 界面是否在前台（决定要不要发通知）。 */
    @Volatile
    var inForeground: Boolean = false

    @Synchronized
    fun init(context: Context) {
        if (::client.isInitialized) return
        appContext = context.applicationContext
        prefs = AppPrefs(context)
        store = MessageStore(context)
        client = WhaleClient(context, prefs, store)
        client.init()
        client.onSendError = { reason ->
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                android.widget.Toast.makeText(context, reason, android.widget.Toast.LENGTH_LONG).show()
            }
        }
        // 日历写操作失败 / 离线操作 → Toast（离线只读缓存，不假装保存成功）
        client.onCalendarToast = { reason ->
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                android.widget.Toast.makeText(context, reason, android.widget.Toast.LENGTH_SHORT).show()
            }
        }
        themeMode.value = ThemeMode.normalize(prefs.theme)
        refreshTheme(context)
        accentState.value = androidx.compose.ui.graphics.Color(prefs.accentColor)
        bubbleState.value = prefs.bubbleRadius ?: 14
        ringState.value = prefs.avatarRing
    }

    fun setTheme(mode: String) {
        val normalized = ThemeMode.normalize(mode)
        prefs.theme = normalized
        themeMode.value = normalized
        refreshTheme()
    }

    /** 根据当前选择（跟随系统/浅色/深色）刷新实际深浅色。 */
    fun refreshTheme(context: Context? = null) {
        val ctx = context ?: appContext ?: return
        val systemDark = (ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        darkState.value = ThemeMode.isDark(themeMode.value, systemDark)
    }
}
