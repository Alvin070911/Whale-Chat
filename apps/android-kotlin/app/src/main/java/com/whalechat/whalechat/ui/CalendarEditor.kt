package com.whalechat.whalechat.ui

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.CalendarItem
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.time.LocalDate
import java.time.LocalTime

/** 打开新建/编辑弹窗的请求：新建时只带 kind；编辑时带 existing。 */
data class CalendarEditorRequest(val kind: String, val existing: CalendarItem? = null)

/**
 * 新建 / 编辑日历条目（日程 / 任务 / 提醒）。
 * 字段与桌面端一致；重复条目编辑可选「仅改这一次 / 从此以后」；保存结果由 WhaleClient 的
 * calendarOpResult 回传，成功关闭、失败留在弹窗里显示原因（同时客户端弹 toast）。
 */
@Composable
fun CalendarEditorDialog(
    client: WhaleClient,
    request: CalendarEditorRequest,
    defaultDate: String,
    onDismiss: () -> Unit,
    onSaved: (String?) -> Unit,
) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val existing = request.existing
    val kind = existing?.kind ?: request.kind
    val editing = existing != null
    val isEvent = kind == CALENDAR_KIND_EVENT
    val isTask = kind == CALENDAR_KIND_TASK
    val isReminder = kind == CALENDAR_KIND_REMINDER
    val isSeries = existing != null && existing.seriesId != null && existing.repeat != CALENDAR_REPEAT_NONE

    var title by remember(request) { mutableStateOf(existing?.title ?: "") }
    var note by remember(request) { mutableStateOf(existing?.note ?: "") }
    var undated by remember(request) { mutableStateOf(isTask && existing != null && existing.date == null) }
    var date by remember(request) {
        mutableStateOf(existing?.date ?: defaultDate)
    }
    var startTime by remember(request) {
        mutableStateOf(
            existing?.startTime ?: when {
                isEvent -> "09:00"
                isReminder -> "21:00"
                else -> null
            },
        )
    }
    var endTime by remember(request) { mutableStateOf(existing?.endTime) }
    var remindBefore by remember(request) {
        mutableStateOf(
            when {
                isReminder -> 0
                existing != null -> existing.remindBefore.takeIf { it in REMIND_VALUES } ?: -1
                else -> 10
            },
        )
    }
    var repeat by remember(request) {
        mutableStateOf(existing?.repeat?.takeIf { REPEAT_LABEL.containsKey(it) } ?: CALENDAR_REPEAT_NONE)
    }
    var scope by remember(request) { mutableStateOf(CALENDAR_SCOPE_SINGLE) }
    var error by remember(request) { mutableStateOf<String?>(null) }
    var submitting by remember(request) { mutableStateOf(false) }
    var baseline by remember(request) { mutableStateOf(0L) }

    val opResult by client.calendarOpResult.collectAsState()

    LaunchedEffect(opResult) {
        val result = opResult ?: return@LaunchedEffect
        if (!submitting || result.seq <= baseline) return@LaunchedEffect
        submitting = false
        if (result.ok) {
            val savedDate = if (undated) null else date
            Toast.makeText(context, if (editing) "已保存" else "已添加", Toast.LENGTH_SHORT).show()
            onSaved(savedDate)
        } else {
            error = result.message ?: "保存失败，请稍后再试"
        }
    }

    val future = isSeries && scope == CALENDAR_SCOPE_FUTURE
    val singleSeries = isSeries && scope == CALENDAR_SCOPE_SINGLE
    val undatedTask = isTask && undated
    val dateLocked = future

    fun submit() {
        if (submitting) return
        val (payload, problem) = buildCalendarPayload(
            editing = editing,
            existing = existing,
            kind = kind,
            isSeries = isSeries,
            scope = scope,
            title = title,
            note = note,
            date = date,
            undated = undatedTask,
            startTime = startTime,
            endTime = endTime,
            remindBefore = remindBefore,
            repeat = repeat,
        )
        if (payload == null) {
            error = problem ?: "请检查填写内容"
            return
        }
        error = null
        baseline = client.calendarOpResult.value?.seq ?: 0L
        submitting = true
        if (!client.calendarSave(payload)) {
            submitting = false
            error = "连不上电脑，暂时不能保存"
        }
    }

    Dialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 14.dp, vertical = 18.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                modifier = Modifier.fillMaxWidth().fillMaxHeight(),
                shape = RoundedCornerShape(20.dp),
                color = colors.bg,
            ) {
                Column(Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 14.dp)) {
                    // 标题栏
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            (if (editing) "编辑" else "新建") + (KIND_LABEL[kind] ?: "条目"),
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.text,
                            modifier = Modifier.weight(1f),
                        )
                        if (isSeries) {
                            Text(
                                "重复条目",
                                fontSize = 10.5.sp,
                                color = colors.accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(colors.accent.copy(alpha = 0.12f))
                                    .padding(horizontal = 6.dp, vertical = 3.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        Box(
                            Modifier.size(32.dp).clip(CircleShape).clickable(enabled = !submitting) { onDismiss() },
                            contentAlignment = Alignment.Center,
                        ) {
                            androidx.compose.material3.Icon(
                                painter = androidx.compose.ui.res.painterResource(com.whalechat.whalechat.R.drawable.ic_close),
                                contentDescription = "关闭",
                                tint = colors.muted,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                    }
                    Spacer(Modifier.height(6.dp))

                    Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                        // 重复条目：改这一次 / 从此以后
                        if (isSeries) {
                            FieldLabel("修改范围")
                            Row(
                                Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(colors.surface2).padding(3.dp),
                            ) {
                                ScopePill("仅改这一次", scope == CALENDAR_SCOPE_SINGLE, Modifier.weight(1f)) {
                                    scope = CALENDAR_SCOPE_SINGLE
                                    error = null
                                }
                                ScopePill("从此以后（整个重复）", scope == CALENDAR_SCOPE_FUTURE, Modifier.weight(1f)) {
                                    scope = CALENDAR_SCOPE_FUTURE
                                    error = null
                                    undated = false
                                }
                            }
                            Spacer(Modifier.height(4.dp))
                            Text(
                                if (future) {
                                    "从这一天起：日期不变，可改时间、标题、备注、提前和重复；后面的重复项一起改。"
                                } else {
                                    "只改这一次：重复规则不变；可改日期、时间、标题、备注和提前。"
                                },
                                fontSize = 10.5.sp,
                                color = colors.muted,
                                lineHeight = 15.sp,
                            )
                            Spacer(Modifier.height(8.dp))
                        }

                        // 标题
                        OutlinedTextField(
                            value = title,
                            onValueChange = {
                                title = it.take(200)
                                error = null
                            },
                            label = { Text("标题", fontSize = 12.sp) },
                            placeholder = {
                                Text(
                                    when (kind) {
                                        CALENDAR_KIND_EVENT -> "例如：开会 / 看牙医"
                                        CALENDAR_KIND_TASK -> "例如：交周报 / 买牛奶"
                                        else -> "例如：吃药 / 给妈妈打电话"
                                    },
                                    fontSize = 12.5.sp,
                                )
                            },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Spacer(Modifier.height(8.dp))

                        // 任务：不设日期
                        if (isTask && !isSeries) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.surface2)
                                    .clickable(enabled = !submitting) {
                                        undated = !undated
                                        error = null
                                    }
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(
                                    Modifier
                                        .size(20.dp)
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(if (undated) colors.accent else Color.Transparent)
                                        .border(1.5.dp, if (undated) colors.accent else colors.muted, RoundedCornerShape(6.dp)),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (undated) {
                                        androidx.compose.material3.Icon(
                                            painter = androidx.compose.ui.res.painterResource(com.whalechat.whalechat.R.drawable.ic_check),
                                            contentDescription = null,
                                            tint = Color.White,
                                            modifier = Modifier.size(12.dp),
                                        )
                                    }
                                }
                                Spacer(Modifier.width(8.dp))
                                Column(Modifier.weight(1f)) {
                                    Text("不设日期（放进待办）", fontSize = 13.sp, color = colors.text)
                                    Text("没有日期的任务会出现在日历下方的「待办」里", fontSize = 10.5.sp, color = colors.muted)
                                }
                            }
                            Spacer(Modifier.height(8.dp))
                        }

                        if (!undatedTask) {
                            // 日期
                            FieldLabel(
                                when {
                                    kind == CALENDAR_KIND_TASK -> "截止日期"
                                    else -> "日期"
                                },
                            )
                            PickerField(
                                valueText = if (date.isBlank()) "" else formatDateCN(date) + " · " + weekdayCN(date),
                                placeholder = "选择日期",
                                enabled = !dateLocked && !submitting,
                                onClick = {
                                    pickDate(context, date) { picked ->
                                        date = picked
                                        error = null
                                    }
                                },
                            )
                            if (dateLocked) {
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    "「从此以后」不能改日期；要换起始日请删掉这个重复后重建。",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                )
                            }
                            Spacer(Modifier.height(8.dp))

                            // 时间
                            when {
                                isEvent -> {
                                    FieldLabel("时间")
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        PickerField(
                                            valueText = startTime ?: "",
                                            placeholder = "开始时间",
                                            enabled = !submitting,
                                            modifier = Modifier.weight(1f),
                                            onClick = {
                                                pickTime(context, startTime) { picked ->
                                                    startTime = picked
                                                    error = null
                                                }
                                            },
                                        )
                                        PickerField(
                                            valueText = endTime ?: "",
                                            placeholder = "结束时间（可选）",
                                            enabled = !submitting,
                                            modifier = Modifier.weight(1f),
                                            onClick = {
                                                pickTime(context, endTime ?: startTime) { picked ->
                                                    endTime = picked
                                                    error = null
                                                }
                                            },
                                            onClear = if (endTime != null) {
                                                {
                                                    endTime = null
                                                    error = null
                                                }
                                            } else {
                                                null
                                            },
                                        )
                                    }
                                }

                                isTask -> {
                                    FieldLabel("截止时间（可选）")
                                    PickerField(
                                        valueText = startTime ?: "",
                                        placeholder = "不设时间（只按日期）",
                                        enabled = !submitting,
                                        onClick = {
                                            pickTime(context, startTime) { picked ->
                                                startTime = picked
                                                error = null
                                            }
                                        },
                                        onClear = if (startTime != null) {
                                            {
                                                startTime = null
                                                error = null
                                            }
                                        } else {
                                            null
                                        },
                                    )
                                }

                                else -> {
                                    FieldLabel("提醒时间")
                                    PickerField(
                                        valueText = startTime ?: "",
                                        placeholder = "选择时间",
                                        enabled = !submitting,
                                        onClick = {
                                            pickTime(context, startTime) { picked ->
                                                startTime = picked
                                                error = null
                                            }
                                        },
                                    )
                                }
                            }
                            Spacer(Modifier.height(8.dp))

                            // 提前提醒 / 重复
                            if (isReminder) {
                                Text(
                                    "提醒就是到点响，不支持提前；想早一点提醒就把时间设早一些。",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                    lineHeight = 15.sp,
                                )
                                Spacer(Modifier.height(8.dp))
                            } else {
                                FieldLabel("提前提醒")
                                SelectField(
                                    value = remindBefore,
                                    options = REMIND_OPTIONS,
                                    enabled = !submitting,
                                    onSelect = {
                                        remindBefore = it
                                        error = null
                                    },
                                )
                                if (isTask && startTime.isNullOrBlank() && remindBefore >= 0) {
                                    Spacer(Modifier.height(3.dp))
                                    Text(
                                        "未填截止时间：按当天 09:00 提醒。",
                                        fontSize = 10.5.sp,
                                        color = colors.accent,
                                    )
                                }
                                Spacer(Modifier.height(8.dp))
                            }

                            FieldLabel("重复")
                            SelectField(
                                value = repeat,
                                options = REPEAT_OPTIONS,
                                enabled = !singleSeries && !submitting,
                                onSelect = {
                                    repeat = it
                                    error = null
                                },
                            )
                            if (singleSeries) {
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    "重复规则不变；要改重复（或取消重复）请选「从此以后」。",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                )
                            } else if (repeat != CALENDAR_REPEAT_NONE && !editing) {
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    "会从这一天起生成后续重复项（默认排到两年后）；每次完成只影响当天。",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                )
                            } else if (repeat != CALENDAR_REPEAT_NONE && existing?.repeat == CALENDAR_REPEAT_NONE) {
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    "会从这一天起变成重复系列，并生成后续重复项。",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                )
                            }
                            Spacer(Modifier.height(8.dp))
                        } else {
                            Text(
                                "没有日期的任务不设时间、不提醒、不重复；想定时提醒就取消「不设日期」并填上时间。",
                                fontSize = 10.5.sp,
                                color = colors.muted,
                                lineHeight = 15.sp,
                            )
                            Spacer(Modifier.height(8.dp))
                        }

                        // 备注
                        OutlinedTextField(
                            value = note,
                            onValueChange = {
                                note = it.take(2000)
                                error = null
                            },
                            label = { Text("备注", fontSize = 12.sp) },
                            placeholder = { Text("可留空，最多 2000 字", fontSize = 12.5.sp) },
                            minLines = 2,
                            maxLines = 5,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Spacer(Modifier.height(6.dp))
                    }

                    // 错误提示 + 操作按钮
                    error?.let { message ->
                        Spacer(Modifier.height(4.dp))
                        Text(message, color = colors.danger, fontSize = 12.sp)
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(top = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TextButton(onClick = { if (!submitting) onDismiss() }, enabled = !submitting) {
                            Text("取消", color = colors.muted, fontSize = 13.sp)
                        }
                        Spacer(Modifier.width(4.dp))
                        Button(onClick = { submit() }, enabled = !submitting) {
                            Text(
                                if (submitting) "保存中…" else if (editing) "保存" else "添加",
                                fontSize = 13.sp,
                            )
                        }
                    }
                }
            }
        }
    }
}

private val REMIND_VALUES = setOf(-1, 0, 5, 10, 15, 30)

/**
 * 拼 calendar.save 的 payload；校验失败返回 (null, 错误文案)。
 * - 新建：带 kind；编辑：带 id + scope（single/future），不带 kind。
 * - 重复条目「仅改这一次」不传 repeat（保持原规则）；「从此以后」不传 date（日期不变）。
 * - 无日期任务：date/startTime/endTime=null、remindBefore=-1、repeat=none。
 */
private fun buildCalendarPayload(
    editing: Boolean,
    existing: CalendarItem?,
    kind: String,
    isSeries: Boolean,
    scope: String,
    title: String,
    note: String,
    date: String,
    undated: Boolean,
    startTime: String?,
    endTime: String?,
    remindBefore: Int,
    repeat: String,
): Pair<JsonObject?, String?> {
    val cleanTitle = title.trim()
    if (cleanTitle.isEmpty()) return null to "请填写标题"
    if (cleanTitle.length > 200) return null to "标题最多 200 字"
    if (note.length > 2000) return null to "备注最多 2000 字"
    val isEvent = kind == CALENDAR_KIND_EVENT
    val isTask = kind == CALENDAR_KIND_TASK
    val isReminder = kind == CALENDAR_KIND_REMINDER
    val future = editing && isSeries && scope == CALENDAR_SCOPE_FUTURE
    val singleSeries = editing && isSeries && scope == CALENDAR_SCOPE_SINGLE
    val undatedTask = isTask && undated

    if (editing && isSeries && isTask && undated) return null to "重复任务不能设为无日期"

    var end: String? = null
    if (!undatedTask) {
        if (date.isBlank()) return null to "请选择日期"
        if (isEvent && startTime.isNullOrBlank()) return null to "请选择开始时间"
        if (isReminder && startTime.isNullOrBlank()) return null to "请选择提醒时间"
        if (isEvent) {
            end = endTime?.takeIf { it.isNotBlank() }
            if (end != null) {
                val startClock = parseTimeStr(startTime)
                val endClock = parseTimeStr(end)
                if (startClock == null || endClock == null || !endClock.isAfter(startClock)) {
                    return null to "结束时间要晚于开始时间"
                }
            }
        }
    }
    val effectiveStart = when {
        isTask -> startTime?.takeIf { it.isNotBlank() }
        else -> startTime
    }
    val effectiveRemind = when {
        isReminder -> 0
        remindBefore in REMIND_VALUES -> remindBefore
        else -> -1
    }

    val payload = buildJsonObject {
        if (editing && existing != null) {
            put("id", JsonPrimitive(existing.id))
            put("scope", JsonPrimitive(if (future) CALENDAR_SCOPE_FUTURE else CALENDAR_SCOPE_SINGLE))
        } else {
            put("kind", JsonPrimitive(kind))
        }
        put("title", JsonPrimitive(cleanTitle))
        put("note", JsonPrimitive(note))
        if (undatedTask) {
            put("date", JsonNull)
            put("startTime", JsonNull)
            put("endTime", JsonNull)
            put("remindBefore", JsonPrimitive(-1))
            put("repeat", JsonPrimitive(CALENDAR_REPEAT_NONE))
        } else {
            if (!future) put("date", JsonPrimitive(date))
            put("startTime", effectiveStart?.let { JsonPrimitive(it) } ?: JsonNull)
            put("endTime", end?.let { JsonPrimitive(it) } ?: JsonNull)
            put("remindBefore", JsonPrimitive(effectiveRemind))
            if (!singleSeries) put("repeat", JsonPrimitive(repeat))
        }
    }
    return payload to null
}

// ---------------- 小控件 ----------------

@Composable
private fun FieldLabel(text: String) {
    val colors = WhaleColors.current
    Text(text, fontSize = 11.sp, color = colors.muted)
    Spacer(Modifier.height(4.dp))
}

@Composable
private fun ScopePill(label: String, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val colors = WhaleColors.current
    Box(
        modifier
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) colors.accent else Color.Transparent)
            .clickable { onClick() }
            .padding(vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            fontSize = 12.sp,
            color = if (selected) Color.White else colors.text,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 点击弹系统日期/时间选择器的字段。 */
@Composable
private fun PickerField(
    valueText: String,
    placeholder: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    onClear: (() -> Unit)? = null,
) {
    val colors = WhaleColors.current
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.surface2)
            .clickable(enabled = enabled) { onClick() }
            .padding(horizontal = 10.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            valueText.ifBlank { placeholder },
            fontSize = 13.sp,
            color = if (valueText.isBlank() || !enabled) colors.muted else colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (onClear != null && valueText.isNotBlank() && enabled) {
            Text(
                "清除",
                fontSize = 11.sp,
                color = colors.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable { onClear() }
                    .padding(horizontal = 5.dp, vertical = 2.dp),
            )
        }
    }
}

/** 下拉选择（提前提醒 / 重复）。 */
@Composable
private fun <T> SelectField(
    value: T,
    options: List<Pair<T, String>>,
    enabled: Boolean,
    onSelect: (T) -> Unit,
) {
    val colors = WhaleColors.current
    var open by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.surface2)
                .clickable(enabled = enabled) { open = true }
                .padding(horizontal = 10.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                options.firstOrNull { it.first == value }?.second ?: "",
                fontSize = 13.sp,
                color = if (enabled) colors.text else colors.muted,
                modifier = Modifier.weight(1f),
            )
            Text("▾", fontSize = 12.sp, color = colors.muted)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            options.forEach { (optionValue, label) ->
                DropdownMenuItem(
                    text = {
                        Text(
                            label,
                            fontSize = 13.sp,
                            color = if (optionValue == value) colors.accent else colors.text,
                        )
                    },
                    onClick = {
                        open = false
                        onSelect(optionValue)
                    },
                )
            }
        }
    }
}

private fun pickDate(context: Context, current: String?, onPick: (String) -> Unit) {
    val initial = parseDateStr(current) ?: LocalDate.now()
    DatePickerDialog(
        context,
        { _, year, month, day -> onPick(toDateStr(LocalDate.of(year, month + 1, day))) },
        initial.year,
        initial.monthValue - 1,
        initial.dayOfMonth,
    ).show()
}

private fun pickTime(context: Context, current: String?, onPick: (String) -> Unit) {
    val initial = parseTimeStr(current) ?: LocalTime.of(9, 0)
    TimePickerDialog(
        context,
        { _, hour, minute -> onPick(normalizeTime(hour, minute)) },
        initial.hour,
        initial.minute,
        true,
    ).show()
}
