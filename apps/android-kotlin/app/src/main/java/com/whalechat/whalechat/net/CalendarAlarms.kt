package com.whalechat.whalechat.net

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import com.whalechat.whalechat.R
import com.whalechat.whalechat.data.AppPrefs
import com.whalechat.whalechat.protocol.CalendarItem
import com.whalechat.whalechat.protocol.CalendarState
import com.whalechat.whalechat.protocol.Wire
import com.whalechat.whalechat.ui.CALENDAR_KIND_EVENT
import com.whalechat.whalechat.ui.CALENDAR_KIND_REMINDER
import com.whalechat.whalechat.ui.CALENDAR_KIND_TASK
import com.whalechat.whalechat.ui.KIND_LABEL
import com.whalechat.whalechat.ui.formatDateCN
import com.whalechat.whalechat.ui.itemTimeLabel
import com.whalechat.whalechat.ui.todayStr
import kotlinx.serialization.json.jsonObject

/**
 * 手机本地提醒（P2）：对已加载、未来、未完成的条目用 AlarmManager 排静音通知。
 *
 * 只读主机同步下来的数据，绝不绕过主机写数据；点击通知打开日历并定位到那一天。
 * 电脑没开 / 手机离线时，手机仍会按上次同步到的提醒时间响（纯本地闹钟）。
 * 最多排最近 100 条；拿不到精确闹钟权限时退回非精确（可能晚几分钟）。
 */
object CalendarAlarms {
    private const val CHANNEL_ID = "whalechat-calendar"
    private const val MAX_ALARMS = 100
    const val ACTION_REMIND = "com.whalechat.whalechat.action.CALENDAR_REMIND"
    private const val EXTRA_ID = "itemId"
    private const val EXTRA_KIND = "kind"
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TIME = "time"
    private const val EXTRA_DATE = "date"
    private const val EXTRA_NOTE = "note"
    private const val EXTRA_TRIGGER_AT = "triggerAt"

    /** 缓存里的日历快照（用于开机重排、到点判断）。 */
    fun cachedState(context: Context): CalendarState? = runCatching {
        val raw = AppPrefs(context.applicationContext).calendarCache ?: return null
        CalendarState.fromJson(Wire.json.parseToJsonElement(raw).jsonObject)
    }.getOrNull()

    /**
     * 计算应该排本地通知的条目（triggerAt 是实际触发时间）：
     * - 已完成 / 没有 remindAt 的不排；
     * - 已经提醒过、且没在稍后中的不排；
     * - 稍后中且 snoozeUntil 在未来的，按 snoozeUntil 排；
     * - 其余按 remindAt；只排未来的，最多最近 100 条。
     */
    /** Reject alarms left behind by deletion, completion, or a changed reminder time. */
    fun isCurrentReminder(item: CalendarItem?, scheduledAt: Long): Boolean {
        if (item == null || item.done) return false
        val remindAt = item.remindAt ?: return false
        val snooze = item.snoozeUntil
        val expected = if (snooze != null) maxOf(remindAt, snooze) else {
            if (item.remindedAt != null) return false
            remindAt
        }
        return expected == scheduledAt
    }

    fun upcoming(state: CalendarState, now: Long = System.currentTimeMillis()): List<Pair<CalendarItem, Long>> {
        val result = mutableListOf<Pair<CalendarItem, Long>>()
        for (item in state.items + state.undated) {
            if (item.done) continue
            val remindAt = item.remindAt ?: continue
            val snooze = item.snoozeUntil
            val trigger = when {
                snooze != null && snooze > now -> maxOf(remindAt, snooze)
                item.remindedAt != null -> continue
                else -> remindAt
            }
            if (trigger <= now) continue
            result.add(item to trigger)
        }
        return result.sortedBy { it.second }.take(MAX_ALARMS)
    }

    /** 按最新快照重排本地提醒：先取消旧的全部，再排新的。 */
    fun schedule(context: Context, state: CalendarState?) {
        val app = context.applicationContext
        val prefs = AppPrefs(app)
        cancelAll(app, prefs)
        if (state == null) return
        val now = System.currentTimeMillis()
        val upcoming = upcoming(state, now)
        if (upcoming.isEmpty()) return
        val manager = app.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val exact = Build.VERSION.SDK_INT < 31 || manager.canScheduleExactAlarms()
        val ids = mutableListOf<String>()
        for ((item, trigger) in upcoming) {
            val requestCode = item.id.hashCode()
            val pending = pendingIntent(app, requestCode, item, trigger) ?: continue
            runCatching {
                if (exact) {
                    manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pending)
                } else {
                    manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pending)
                }
                ids.add(requestCode.toString())
            }
        }
        prefs.calendarAlarmIds = ids.joinToString(",")
    }

    /** 取消本应用排过的全部日历提醒。 */
    fun cancelAll(context: Context, prefs: AppPrefs = AppPrefs(context.applicationContext)) {
        val app = context.applicationContext
        val manager = app.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val codes = prefs.calendarAlarmIds.split(",").mapNotNull { it.trim().toIntOrNull() }
        for (code in codes) {
            val intent = Intent(app, CalendarAlarmReceiver::class.java).apply { action = ACTION_REMIND }
            val pending = PendingIntent.getBroadcast(
                app,
                code,
                intent,
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
            )
            if (pending != null) {
                runCatching { manager.cancel(pending) }
                pending.cancel()
            }
        }
        prefs.calendarAlarmIds = ""
    }

    private fun pendingIntent(context: Context, requestCode: Int, item: CalendarItem, triggerAt: Long): PendingIntent? {
        val intent = Intent(context, CalendarAlarmReceiver::class.java).apply {
            action = ACTION_REMIND
            putExtra(EXTRA_ID, item.id)
            putExtra(EXTRA_KIND, item.kind)
            putExtra(EXTRA_TITLE, item.title)
            putExtra(EXTRA_TIME, itemTimeLabel(item))
            putExtra(EXTRA_DATE, item.date ?: "")
            putExtra(EXTRA_NOTE, item.note)
            putExtra(EXTRA_TRIGGER_AT, triggerAt)
        }
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** 建静音提醒渠道：高优先级（可 heads-up），但不响不震不亮灯。 */
    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = manager.getNotificationChannel(CHANNEL_ID)
        val ok = existing != null &&
            existing.importance >= NotificationManager.IMPORTANCE_HIGH &&
            existing.sound == null &&
            !existing.shouldVibrate()
        if (ok) return
        // 渠道的声音设置建好就改不了，只能删了重建
        if (existing != null) manager.deleteNotificationChannel(CHANNEL_ID)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "日历提醒",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "日历里的日程 / 任务 / 提醒到点时在手机上提醒（静音、不震动）"
            setSound(null, null)
            enableVibration(false)
            enableLights(false)
        }
        manager.createNotificationChannel(channel)
    }

    /** 到点弹一条静音通知；点击打开日历并定位到那一天。 */
    fun notifyDue(context: Context, itemId: String, kind: String, title: String, time: String, date: String, note: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        ensureChannel(context)
        val kindLabel = KIND_LABEL[kind] ?: "提醒"
        val dateLabel = if (date.isNotBlank() && date != todayStr()) formatDateCN(date) else ""
        val line = listOf(time, dateLabel, note.trim().take(80)).filter { it.isNotBlank() }.joinToString(" · ")
        val intent = Intent(context, com.whalechat.whalechat.ui.MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("calendarDate", date)
        }
        val pending = PendingIntent.getActivity(
            context,
            ("cal:" + itemId).hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification: Notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("⏰ " + kindLabel + "：" + title)
            .setContentText(line)
            .setStyle(Notification.BigTextStyle().bigText(if (line.isBlank()) title else line))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(("cal:" + itemId).hashCode(), notification)
    }
}

/** 到点广播：只负责弹通知；是否还该响以缓存快照里的最新状态为准（已删/已完成就不响）。 */
class CalendarAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != CalendarAlarms.ACTION_REMIND) return
        val id = intent.getStringExtra("itemId") ?: return
        val cached = CalendarAlarms.cachedState(context) ?: return
        val item = (cached.items + cached.undated).firstOrNull { it.id == id }
        val scheduledAt = intent.getLongExtra("triggerAt", Long.MIN_VALUE)
        if (!CalendarAlarms.isCurrentReminder(item, scheduledAt)) return
        val kind = intent.getStringExtra("kind") ?: CALENDAR_KIND_EVENT
        val title = intent.getStringExtra("title") ?: "日历提醒"
        val time = intent.getStringExtra("time") ?: ""
        val date = intent.getStringExtra("date") ?: ""
        val note = intent.getStringExtra("note") ?: ""
        runCatching { CalendarAlarms.notifyDue(context, id, kind, title, time, date, note) }
    }
}

/** 开机 / 应用更新后重排本地提醒（AlarmManager 的闹钟重启后会丢）。 */
class CalendarBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val state = CalendarAlarms.cachedState(context)
        if (state != null) runCatching { CalendarAlarms.schedule(context, state) }
    }
}
