package com.whalechat.whalechat.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.whalechat.whalechat.R
import com.whalechat.whalechat.net.ClientStatus
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_SOLAR_TERM
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_STATUTORY
import com.whalechat.whalechat.protocol.CALENDAR_FESTIVAL_TRADITIONAL
import com.whalechat.whalechat.protocol.CALENDAR_HOLIDAY_REST
import com.whalechat.whalechat.protocol.CalendarDayInfo
import com.whalechat.whalechat.protocol.CalendarDiary
import com.whalechat.whalechat.protocol.CalendarItem
import java.time.LocalDate

private val EVENT_COLOR = Color(0xFF00A1D6)
private val TASK_COLOR = Color(0xFF2BC48A)
private val REMINDER_COLOR = Color(0xFFFF9F0A)
private val DIARY_COLOR = Color(0xFFFB7299)

private val DOT_ORDER = listOf("diary", CALENDAR_KIND_EVENT, CALENDAR_KIND_TASK, CALENDAR_KIND_REMINDER)

private fun kindColor(kind: String): Color = when (kind) {
    CALENDAR_KIND_EVENT -> EVENT_COLOR
    CALENDAR_KIND_TASK -> TASK_COLOR
    else -> REMINDER_COLOR
}

private fun dotColor(kind: String): Color = if (kind == "diary") DIARY_COLOR else kindColor(kind)

/** 节日/节气配色：法定/传统用强调色、节气用蓝色、公历节日用弱化色；深浅色都从 WhalePalette 取，保证可读。 */
private fun festivalColor(kind: String?, colors: WhalePalette): Color = when (normalizedFestivalKind(kind)) {
    CALENDAR_FESTIVAL_STATUTORY, CALENDAR_FESTIVAL_TRADITIONAL -> colors.accent
    CALENDAR_FESTIVAL_SOLAR_TERM -> colors.teal
    else -> colors.muted
}

/**
 * 日历 tab：月历 + 选中日安排 + 待办 + 只读日记。
 * 数据来自 WhaleClient.calendar（主机 WS 同步 + 本地缓存）；写操作走 calendar 帧，成功靠主机 refresh 重拉。
 */
@Composable
fun CalendarScreen(client: WhaleClient) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val state by client.calendar.collectAsState()
    val status by client.status.collectAsState()
    val loading by client.calendarLoading.collectAsState()
    val targetDate by Whale.calendarTargetDate.collectAsState()
    val online = status == ClientStatus.Connected

    val todayDate = remember { LocalDate.now() }
    val today = remember { toDateStr(todayDate) }
    var selectedDate by remember { mutableStateOf(today) }
    var year by remember { mutableStateOf(todayDate.year) }
    var month by remember { mutableStateOf(todayDate.monthValue) }
    var editor by remember { mutableStateOf<CalendarEditorRequest?>(null) }
    var deleteTarget by remember { mutableStateOf<CalendarItem?>(null) }

    // 通知点击 / 深链带日期：跳到那一天；消费后清空
    LaunchedEffect(targetDate) {
        val raw = targetDate ?: return@LaunchedEffect
        val parsed = parseDateStr(raw)
        if (parsed != null) {
            selectedDate = toDateStr(parsed)
            year = parsed.year
            month = parsed.monthValue
        }
        Whale.calendarTargetDate.value = null
    }

    val cells = remember(year, month) { buildMonthCells(year, month) }
    val gridFrom = cells.first().date
    val gridTo = cells.last().date

    fun selectDate(date: String) {
        selectedDate = date
        val parsed = parseDateStr(date) ?: return
        if (parsed.year != year || parsed.monthValue != month) {
            year = parsed.year
            month = parsed.monthValue
        }
    }

    fun goMonth(delta: Int) {
        val (nextYear, nextMonth) = shiftMonth(year, month, delta)
        year = nextYear
        month = nextMonth
        selectedDate = if (nextYear == todayDate.year && nextMonth == todayDate.monthValue) {
            today
        } else {
            toDateStr(LocalDate.of(nextYear, nextMonth, 1))
        }
    }

    fun goToday() {
        year = todayDate.year
        month = todayDate.monthValue
        selectedDate = today
    }

    // 切换月份 / 首次进入：按可见月历范围（含上下月补位）向主机拉取；范围没变时自动跳过
    LaunchedEffect(gridFrom, gridTo) {
        client.requestCalendarRange(gridFrom, gridTo)
    }

    val currentState = state
    val now = remember(currentState, selectedDate) { System.currentTimeMillis() }
    val dayItems = remember(currentState, selectedDate) {
        sortCalendarItems(currentState?.items?.filter { it.date == selectedDate } ?: emptyList())
    }
    val dayDiaries = remember(currentState, selectedDate) {
        sortDiariesByTime(currentState?.diaries?.filter { it.date == selectedDate } ?: emptyList())
    }
    val undatedTasks = remember(currentState) {
        sortCalendarItems(currentState?.undated?.filter { it.date == null } ?: emptyList())
    }
    val dotMap: Map<String, Set<String>> = remember(currentState) {
        val map = mutableMapOf<String, MutableSet<String>>()
        currentState?.diaries?.forEach { diary ->
            if (diary.date.isNotBlank()) map.getOrPut(diary.date) { linkedSetOf() }.add("diary")
        }
        currentState?.items?.forEach { item ->
            val date = item.date
            if (date != null) map.getOrPut(date) { linkedSetOf() }.add(item.kind)
        }
        map
    }
    val dayMap = remember(currentState) { calendarDayMap(currentState?.days ?: emptyList()) }

    Box(Modifier.fillMaxSize().background(colors.bg)) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 22.dp),
        ) {
            item(key = "header") {
                CalendarHeader(
                    year = year,
                    month = month,
                    loading = loading && online,
                    online = online,
                    onPrev = { goMonth(-1) },
                    onNext = { goMonth(1) },
                    onToday = { goToday() },
                )
            }
            if (!online && currentState != null) {
                item(key = "offline-banner") { OfflineBanner() }
            }
            when {
                currentState == null && !online -> {
                    item(key = "offline-empty") {
                        OfflineEmptyState(
                            onRetry = {
                                client.connect()
                                client.calendarRefresh()
                            },
                        )
                    }
                }

                currentState == null -> {
                    item(key = "loading") { CalendarLoadingState() }
                }

                else -> {
                    item(key = "grid") {
                        MonthGrid(
                            cells = cells,
                            selectedDate = selectedDate,
                            today = today,
                            dotMap = dotMap,
                            dayMap = dayMap,
                            onSelect = { selectDate(it) },
                        )
                    }
                    item(key = "day-header") {
                        SelectedDayHeader(
                            selectedDate = selectedDate,
                            today = today,
                            dayInfo = dayMap[selectedDate],
                            onAdd = { kind -> editor = CalendarEditorRequest(kind) },
                        )
                    }
                    if (dayItems.isEmpty()) {
                        item(key = "day-empty") {
                            DayEmptyState(onAdd = { editor = CalendarEditorRequest(CALENDAR_KIND_EVENT) })
                        }
                    } else {
                        items(dayItems, key = { "day-" + it.id }) { item ->
                            ArrangementCard(
                                item = item,
                                now = now,
                                today = today,
                                onToggleDone = { client.calendarComplete(item.id, !item.done) },
                                onEdit = { editor = CalendarEditorRequest(item.kind, item) },
                                onDelete = { deleteTarget = item },
                            )
                        }
                    }
                    item(key = "diary-header") { DiarySectionHeader(dayDiaries.size) }
                    if (dayDiaries.isEmpty()) {
                        item(key = "diary-empty") { DiaryEmptyState() }
                    } else {
                        items(dayDiaries, key = { "diary-" + it.id }) { diary ->
                            DiaryCard(client = client, diary = diary)
                        }
                    }
                    if (undatedTasks.isNotEmpty()) {
                        item(key = "todo-header") { TodoSectionHeader(undatedTasks.size) }
                        items(undatedTasks, key = { "todo-" + it.id }) { item ->
                            ArrangementCard(
                                item = item,
                                now = now,
                                today = today,
                                onToggleDone = { client.calendarComplete(item.id, !item.done) },
                                onEdit = { editor = CalendarEditorRequest(item.kind, item) },
                                onDelete = { deleteTarget = item },
                            )
                        }
                    }
                    item(key = "bottom-space") { Spacer(Modifier.height(10.dp)) }
                }
            }
        }
    }

    editor?.let { request ->
        CalendarEditorDialog(
            client = client,
            request = request,
            defaultDate = selectedDate,
            onDismiss = { editor = null },
            onSaved = { savedDate ->
                editor = null
                if (savedDate != null && savedDate != selectedDate) selectDate(savedDate)
            },
        )
    }

    deleteTarget?.let { item ->
        DeleteConfirmDialog(
            item = item,
            onDismiss = { deleteTarget = null },
            onConfirm = { scope ->
                val sent = client.calendarDelete(item.id, scope)
                deleteTarget = null
                if (sent) Toast.makeText(context, "已删除", Toast.LENGTH_SHORT).show()
            },
        )
    }
}

// ---------------- 页面区块 ----------------

@Composable
private fun CalendarHeader(
    year: Int,
    month: Int,
    loading: Boolean,
    online: Boolean,
    onPrev: () -> Unit,
    onNext: () -> Unit,
    onToday: () -> Unit,
) {
    val colors = WhaleColors.current
    Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("日历", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = colors.text)
            Spacer(Modifier.width(8.dp))
            if (loading) {
                Text("同步中…", fontSize = 11.sp, color = colors.muted)
            } else if (!online) {
                Text(
                    "离线",
                    fontSize = 10.5.sp,
                    color = colors.muted,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(colors.surface2)
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
            Spacer(Modifier.weight(1f))
            Text(
                "今天",
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.accent.copy(alpha = 0.12f))
                    .clickable { onToday() }
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        Spacer(Modifier.height(2.dp))
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            Box(
                Modifier.size(36.dp).clip(CircleShape).clickable { onPrev() },
                contentAlignment = Alignment.Center,
            ) { ChevronLeftIcon(size = 20.dp, color = colors.text) }
            Text(
                monthLabel(year, month),
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.text,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
            Box(
                Modifier.size(36.dp).clip(CircleShape).clickable { onNext() },
                contentAlignment = Alignment.Center,
            ) { ChevronRightIcon(size = 20.dp, color = colors.text) }
        }
    }
}

@Composable
private fun OfflineBanner() {
    val colors = WhaleColors.current
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(colors.surface2)
            .padding(horizontal = 10.dp, vertical = 7.dp),
    ) {
        Text(
            "连不上电脑，显示的是上次同步的日历；新建/修改要先连上电脑。",
            fontSize = 11.sp,
            color = colors.muted,
            lineHeight = 15.sp,
        )
    }
}

@Composable
private fun CalendarLoadingState() {
    val colors = WhaleColors.current
    Box(Modifier.fillMaxWidth().padding(vertical = 48.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Icon(
                painter = painterResource(R.drawable.ic_calendar),
                contentDescription = null,
                tint = colors.muted,
                modifier = Modifier.size(36.dp),
            )
            Spacer(Modifier.height(10.dp))
            Text("正在加载日历…", fontSize = 12.5.sp, color = colors.muted)
        }
    }
}

@Composable
private fun OfflineEmptyState(onRetry: () -> Unit) {
    val colors = WhaleColors.current
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(
            painter = painterResource(R.drawable.ic_calendar),
            contentDescription = null,
            tint = colors.muted,
            modifier = Modifier.size(42.dp),
        )
        Spacer(Modifier.height(12.dp))
        Text("连不上电脑", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
        Spacer(Modifier.height(4.dp))
        Text("日历还没同步过；连上电脑后会自动加载。", fontSize = 12.sp, color = colors.muted)
        Spacer(Modifier.height(14.dp))
        Text(
            "重试",
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = colors.accent,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(colors.accent.copy(alpha = 0.12f))
                .clickable { onRetry() }
                .padding(horizontal = 20.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun MonthGrid(
    cells: List<CalendarMonthCell>,
    selectedDate: String,
    today: String,
    dotMap: Map<String, Set<String>>,
    dayMap: Map<String, CalendarDayInfo>,
    onSelect: (String) -> Unit,
) {
    val colors = WhaleColors.current
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(colors.surface)
            .padding(horizontal = 6.dp, vertical = 8.dp),
    ) {
        Row(Modifier.fillMaxWidth()) {
            WEEKDAYS.forEach { label ->
                Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                    Text(label, fontSize = 11.sp, color = colors.muted)
                }
            }
        }
        Spacer(Modifier.height(2.dp))
        cells.chunked(7).forEach { week ->
            Row(Modifier.fillMaxWidth()) {
                week.forEach { cell ->
                    val selected = cell.date == selectedDate
                    val isToday = cell.date == today
                    val dots = DOT_ORDER.filter { dotMap[cell.date]?.contains(it) == true }.take(3)
                    val dayInfo = dayMap[cell.date]
                    val primaryLabel = primaryDayLabel(dayInfo)
                    val primaryKind = primaryDayKind(dayInfo)
                    val dim = if (cell.inMonth) 1f else 0.55f
                    Box(
                        Modifier
                            .weight(1f)
                            .height(64.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { onSelect(cell.date) },
                    ) {
                        Column(
                            Modifier.fillMaxSize().padding(horizontal = 1.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            // 顶部一行留给「休/班」角标（右上角），不遮挡日期数字
                            Row(
                                Modifier.fillMaxWidth().height(14.dp),
                                horizontalArrangement = Arrangement.End,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                HolidayBadge(holiday = dayInfo?.holiday, dimmed = !cell.inMonth)
                            }
                            Box(
                                Modifier
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .then(
                                        when {
                                            selected -> Modifier.background(colors.accent)
                                            isToday -> Modifier.border(1.dp, colors.accent, CircleShape)
                                            else -> Modifier
                                        },
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    (parseDateStr(cell.date)?.dayOfMonth ?: 0).toString(),
                                    fontSize = 13.sp,
                                    fontWeight = if (selected || isToday) FontWeight.SemiBold else FontWeight.Normal,
                                    color = when {
                                        selected -> Color.White
                                        cell.inMonth -> colors.text
                                        else -> colors.muted.copy(alpha = 0.6f)
                                    },
                                )
                            }
                            // 主标签：法定/传统 > 节气 > 公历；没有节日时回退官方假期名；长名字省略，不撑破格子
                            Text(
                                primaryLabel ?: "",
                                fontSize = 9.sp,
                                lineHeight = 11.sp,
                                fontWeight = if (isMajorFestivalKind(primaryKind)) FontWeight.Medium else FontWeight.Normal,
                                color = festivalColor(primaryKind, colors).copy(alpha = dim),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth().height(13.dp).padding(top = 1.dp, start = 1.dp, end = 1.dp),
                            )
                            Row(
                                Modifier.height(8.dp).padding(top = 2.dp),
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                dots.forEach { kind ->
                                    Box(
                                        Modifier
                                            .size(4.dp)
                                            .clip(CircleShape)
                                            .background(dotColor(kind).copy(alpha = dim)),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SelectedDayHeader(
    selectedDate: String,
    today: String,
    dayInfo: CalendarDayInfo?,
    onAdd: (String) -> Unit,
) {
    val colors = WhaleColors.current
    val entries = remember(dayInfo) { dayDisplayEntries(dayInfo) }
    val badge = holidayBadgeLabel(dayInfo?.holiday)
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(top = 10.dp, bottom = 4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                formatDateCN(selectedDate),
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.text,
            )
            Spacer(Modifier.width(6.dp))
            Text(weekdayCN(selectedDate), fontSize = 12.5.sp, color = colors.muted)
            if (selectedDate == today) {
                Spacer(Modifier.width(6.dp))
                Text(
                    "今天",
                    fontSize = 10.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(colors.accent)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                )
            }
        }
        // 当天全部节日/节气 + 休/班：横向可滚动，名字再多也不会挤出屏幕
        if (badge != null || entries.isNotEmpty()) {
            Spacer(Modifier.height(7.dp))
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                HolidayBadge(holiday = dayInfo?.holiday, compact = false)
                entries.forEach { entry -> FestivalChip(entry) }
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AddButton("+ 日程", kindColor(CALENDAR_KIND_EVENT)) { onAdd(CALENDAR_KIND_EVENT) }
            AddButton("+ 任务", kindColor(CALENDAR_KIND_TASK)) { onAdd(CALENDAR_KIND_TASK) }
            AddButton("+ 提醒", kindColor(CALENDAR_KIND_REMINDER)) { onAdd(CALENDAR_KIND_REMINDER) }
        }
    }
}

/** 「休/班」角标：休=强调色实心（白字，与选中日/今天牌一致）；班=中性底 + 深/浅自适应文字；深浅色都可读。 */
@Composable
private fun HolidayBadge(holiday: String?, compact: Boolean = true, dimmed: Boolean = false) {
    val label = holidayBadgeLabel(holiday) ?: return
    val colors = WhaleColors.current
    val rest = holiday == CALENDAR_HOLIDAY_REST
    val alpha = if (dimmed) 0.55f else 1f
    val shape = RoundedCornerShape(if (compact) 4.dp else 6.dp)
    val bg = if (rest) colors.accent else colors.surface2
    val fg = if (rest) Color.White else colors.text.copy(alpha = 0.72f)
    Text(
        label,
        fontSize = if (compact) 8.5.sp else 10.5.sp,
        lineHeight = if (compact) 10.sp else 13.sp,
        fontWeight = FontWeight.SemiBold,
        color = fg.copy(alpha = fg.alpha * alpha),
        maxLines = 1,
        modifier = Modifier
            .clip(shape)
            .background(bg.copy(alpha = bg.alpha * alpha))
            .then(
                if (rest) {
                    Modifier
                } else {
                    Modifier.border(0.5.dp, colors.muted.copy(alpha = 0.35f * alpha), shape)
                },
            )
            .padding(horizontal = if (compact) 3.dp else 6.dp, vertical = if (compact) 0.5.dp else 2.dp),
    )
}

/** 选中日头部的节日/节气小牌：法定/传统=强调色、节气=蓝色、公历=弱化色；横向滚动单行不换行。 */
@Composable
private fun FestivalChip(entry: CalendarDayEntry) {
    val colors = WhaleColors.current
    val tone = festivalColor(entry.kind, colors)
    Text(
        entry.name,
        fontSize = 11.5.sp,
        fontWeight = if (isMajorFestivalKind(entry.kind)) FontWeight.SemiBold else FontWeight.Medium,
        color = tone,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(tone.copy(alpha = 0.12f))
            .padding(horizontal = 7.dp, vertical = 3.dp),
    )
}

@Composable
private fun AddButton(text: String, color: Color, onClick: () -> Unit) {
    val colors = WhaleColors.current
    Box(
        Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(colors.surface)
            .border(1.dp, color.copy(alpha = 0.4f), RoundedCornerShape(999.dp))
            .clickable { onClick() }
            .padding(horizontal = 12.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = color)
    }
}

@Composable
private fun KindChip(kind: String) {
    val color = kindColor(kind)
    Text(
        KIND_LABEL[kind] ?: kind,
        fontSize = 10.sp,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(color.copy(alpha = 0.14f))
            .padding(horizontal = 5.dp, vertical = 2.dp),
    )
}

@Composable
private fun BadgeChip(badge: CalendarBadge) {
    val colors = WhaleColors.current
    val tone = when (badge.tone) {
        "missed" -> colors.danger
        "snooze" -> colors.teal
        "remind" -> colors.accent
        "author" -> if (badge.label == "大肥鱼") colors.accent else colors.muted
        else -> colors.muted
    }
    Text(
        badge.label,
        fontSize = 10.sp,
        color = tone,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(tone.copy(alpha = 0.12f))
            .padding(horizontal = 5.dp, vertical = 2.dp),
    )
}

@Composable
private fun ArrangementCard(
    item: CalendarItem,
    now: Long,
    today: String,
    onToggleDone: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = WhaleColors.current
    val timeText = itemTimeLabel(item)
    val badges = remember(item, now, today) { itemBadges(item, now, today) }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .clickable { onEdit() }
            .padding(horizontal = 10.dp, vertical = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.Top) {
            // 完成勾选（只影响这一次）
            Box(
                Modifier
                    .padding(top = 1.dp)
                    .clip(CircleShape)
                    .clickable { onToggleDone() }
                    .padding(2.dp),
            ) {
                Box(
                    Modifier
                        .size(21.dp)
                        .clip(CircleShape)
                        .background(if (item.done) colors.accent else Color.Transparent)
                        .border(1.5.dp, if (item.done) colors.accent else colors.muted, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    if (item.done) {
                        Icon(
                            painter = painterResource(R.drawable.ic_check),
                            contentDescription = "取消完成",
                            tint = Color.White,
                            modifier = Modifier.size(12.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    KindChip(item.kind)
                    if (timeText.isNotEmpty()) {
                        Spacer(Modifier.width(6.dp))
                        Text(
                            timeText,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (item.done) colors.muted else colors.text.copy(alpha = 0.82f),
                        )
                    }
                    if (item.done) {
                        Spacer(Modifier.width(6.dp))
                        Text("已完成", fontSize = 10.sp, color = colors.muted)
                    }
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    item.title,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (item.done) colors.muted else colors.text,
                    textDecoration = if (item.done) TextDecoration.LineThrough else null,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (item.note.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        item.note,
                        fontSize = 12.sp,
                        color = colors.muted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                        lineHeight = 17.sp,
                    )
                }
                if (badges.isNotEmpty()) {
                    Spacer(Modifier.height(5.dp))
                    Row(
                        Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        badges.forEach { BadgeChip(it) }
                    }
                }
            }
            Spacer(Modifier.width(2.dp))
            Column(horizontalAlignment = Alignment.End) {
                Text(
                    "编辑",
                    fontSize = 11.sp,
                    color = colors.accent,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { onEdit() }
                        .padding(horizontal = 5.dp, vertical = 4.dp),
                )
                Text(
                    "删除",
                    fontSize = 11.sp,
                    color = colors.muted,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { onDelete() }
                        .padding(horizontal = 5.dp, vertical = 4.dp),
                )
            }
        }
    }
}

@Composable
private fun DayEmptyState(onAdd: () -> Unit) {
    val colors = WhaleColors.current
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .padding(horizontal = 14.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("这一天还没有安排", fontSize = 13.sp, color = colors.muted)
        Spacer(Modifier.height(8.dp))
        Text(
            "＋ 新建",
            fontSize = 12.5.sp,
            fontWeight = FontWeight.SemiBold,
            color = colors.accent,
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(colors.accent.copy(alpha = 0.12f))
                .clickable { onAdd() }
                .padding(horizontal = 14.dp, vertical = 6.dp),
        )
        Spacer(Modifier.height(5.dp))
        Text("也可以用上面的 + 任务 / + 提醒", fontSize = 10.5.sp, color = colors.muted)
    }
}

@Composable
private fun DiarySectionHeader(count: Int) {
    val colors = WhaleColors.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(top = 14.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("日记", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
        Spacer(Modifier.width(6.dp))
        Text("只读 · 在电脑上写", fontSize = 10.5.sp, color = colors.muted)
        Spacer(Modifier.weight(1f))
        if (count > 0) Text("$count 篇", fontSize = 11.sp, color = colors.muted)
    }
}

@Composable
private fun DiaryEmptyState() {
    val colors = WhaleColors.current
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .padding(horizontal = 12.dp, vertical = 14.dp),
    ) {
        Text("这一天还没有日记", fontSize = 12.5.sp, color = colors.muted)
    }
}

@Composable
private fun DiaryCard(client: WhaleClient, diary: CalendarDiary) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val isDsh = diary.author == "dsh"
    val authorLabel = when (diary.author) {
        "dsh" -> "大肥鱼"
        "pc" -> "我"
        else -> diary.author.ifBlank { "我" }
    }
    val authorColor = if (isDsh) colors.accent else colors.teal
    val images = diary.media.filter { it.kind == "image" || it.kind == "sticker" }
    val files = diary.media.filter { it.kind != "image" && it.kind != "sticker" }
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .padding(horizontal = 12.dp, vertical = 11.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                authorLabel,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = authorColor,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(authorColor.copy(alpha = 0.12f))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            )
            if (diary.mood.isNotBlank()) {
                Spacer(Modifier.width(6.dp))
                Text(
                    moodEmoji(diary.mood) + " " + diary.mood,
                    fontSize = 11.sp,
                    color = colors.text.copy(alpha = 0.7f),
                )
            }
            Spacer(Modifier.weight(1f))
            Text(clockLabel(diary.createdAt), fontSize = 10.5.sp, color = colors.muted)
        }
        if (diary.text.isNotBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(diary.text, fontSize = 13.5.sp, color = colors.text, lineHeight = 20.sp)
        }
        if (images.isNotEmpty()) {
            Spacer(Modifier.height(8.dp))
            Row(
                Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                images.forEach { media ->
                    AsyncImage(
                        model = ImageRequest.Builder(context)
                            .data(client.mediaUrl(media.mediaId))
                            .addHeader("Authorization", client.authHeader() ?: "")
                            .build(),
                        contentDescription = if (media.kind == "sticker") "日记表情" else "日记图片",
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(if (media.kind == "sticker") 58.dp else 78.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.surface2),
                    )
                }
            }
        }
        files.forEach { media ->
            Spacer(Modifier.height(6.dp))
            Text(
                (if (media.kind == "video") "🎬 " else "📎 ") +
                    (media.name ?: if (media.kind == "video") "视频" else "文件"),
                fontSize = 11.5.sp,
                color = colors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun TodoSectionHeader(count: Int) {
    val colors = WhaleColors.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(top = 16.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("待办", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
        Spacer(Modifier.width(6.dp))
        Text("没有日期的任务 · $count 条", fontSize = 10.5.sp, color = colors.muted)
    }
}

// ---------------- 删除确认 ----------------

@Composable
private fun DeleteConfirmDialog(
    item: CalendarItem,
    onDismiss: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    val colors = WhaleColors.current
    val isSeries = item.seriesId != null && item.repeat != CALENDAR_REPEAT_NONE
    val kindLabel = KIND_LABEL[item.kind] ?: "条目"
    Dialog(onDismissRequest = onDismiss) {
        androidx.compose.material3.Surface(
            shape = RoundedCornerShape(18.dp),
            color = colors.bg,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(18.dp).fillMaxWidth()) {
                Text(
                    if (isSeries) "删除重复$kindLabel" else "删除这条$kindLabel？",
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.text,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "「" + item.title + "」",
                    fontSize = 13.sp,
                    color = colors.text.copy(alpha = 0.86f),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    if (isSeries) {
                        "这是一个重复条目：可以只删这一次，或删除这一天及以后的整个重复（之前的记录保留）。"
                    } else {
                        "删掉后不能恢复。"
                    },
                    fontSize = 12.sp,
                    color = colors.muted,
                    lineHeight = 18.sp,
                )
                Spacer(Modifier.height(14.dp))
                if (isSeries) {
                    DialogAction("仅删除这一次", colors.accent, filled = true) { onConfirm(CALENDAR_SCOPE_SINGLE) }
                    Spacer(Modifier.height(8.dp))
                    DialogAction("删除整个重复（从这次起）", colors.danger, filled = false) { onConfirm(CALENDAR_SCOPE_FUTURE) }
                    Spacer(Modifier.height(8.dp))
                    DialogAction("取消", colors.muted, filled = false) { onDismiss() }
                } else {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = onDismiss) { Text("取消", color = colors.muted, fontSize = 13.sp) }
                        Spacer(Modifier.width(6.dp))
                        TextButton(onClick = { onConfirm(CALENDAR_SCOPE_SINGLE) }) {
                            Text("删除", color = colors.danger, fontSize = 13.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DialogAction(text: String, color: Color, filled: Boolean, onClick: () -> Unit) {
    val colors = WhaleColors.current
    Box(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (filled) color.copy(alpha = 0.14f) else colors.surface2)
            .clickable { onClick() }
            .padding(vertical = 11.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = if (filled || color == colors.danger) color else colors.text)
    }
}
