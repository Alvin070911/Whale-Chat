package com.whalechat.whalechat.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.PersonaQuizAnswer
import com.whalechat.whalechat.protocol.PersonaQuizMeta
import com.whalechat.whalechat.protocol.PersonaQuizQuestion
import com.whalechat.whalechat.protocol.PersonaQuizResult
import com.whalechat.whalechat.protocol.prefillRelationshipAnswer
import com.whalechat.whalechat.protocol.validatePersonaQuizInput
import kotlinx.coroutines.launch

/**
 * 人格选择题（v1.4 契约 2 / 6）：读 GET /persona/quiz，选简易 / 具体，填名字与关系预选，
 * 逐题单选 / 多选 / 自定义，POST /persona/quiz；生成后把 Markdown 交给调用方写入人格字段。
 */
@Composable
internal fun PersonaQuizDialog(
    client: WhaleClient,
    initialName: String = "",
    initialRelationship: String = "",
    onDismiss: () -> Unit,
    onGenerated: (PersonaQuizResult) -> Unit,
) {
    val colors = WhaleColors.current
    val scope = rememberCoroutineScope()
    var meta by remember { mutableStateOf<PersonaQuizMeta?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableStateOf(0) }
    var mode by remember { mutableStateOf("simple") }
    var name by remember { mutableStateOf(initialName.trim().take(24)) }
    var answers by remember { mutableStateOf<Map<String, PersonaQuizAnswer>>(emptyMap()) }
    var prefilledFor by remember { mutableStateOf<PersonaQuizMeta?>(null) }
    var submitting by remember { mutableStateOf(false) }
    var submitError by remember { mutableStateOf<String?>(null) }
    var attempted by remember { mutableStateOf(false) }

    LaunchedEffect(reload) {
        loading = true
        loadError = null
        client.personaQuizMeta()
            .onSuccess { meta = it; loading = false }
            .onFailure { loadError = it.message ?: "读取题库失败"; loading = false }
    }

    // 题库到位后：默认模式、关系题用弹窗已填的关系预选（命中预设选选项，否则填自定义）
    LaunchedEffect(meta) {
        val current = meta ?: return@LaunchedEffect
        if (prefilledFor === current) return@LaunchedEffect
        prefilledFor = current
        val modes = current.resolvedModes()
        if (modes.none { it.id == mode }) mode = modes.firstOrNull()?.id ?: "simple"
        val relationQuestion = current.relationshipQuestion()
        if (relationQuestion != null && initialRelationship.isNotBlank() && answers[relationQuestion.id] == null) {
            answers = answers + (relationQuestion.id to prefillRelationshipAnswer(relationQuestion, initialRelationship))
        }
    }

    val visibleQuestions = meta?.questionsFor(mode) ?: emptyList()
    val validationError = if (attempted && meta != null) {
        validatePersonaQuizInput(meta!!, mode, name, answers)
    } else {
        null
    }
    val shownError = submitError ?: validationError

    Dialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 12.dp, vertical = 20.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = colors.bg,
                modifier = Modifier.fillMaxWidth().fillMaxHeight(0.95f),
            ) {
                Column(Modifier.fillMaxSize()) {
                    // 标题栏
                    Row(
                        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                meta?.title?.takeIf { it.isNotBlank() } ?: "人格选择题",
                                fontSize = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.text,
                            )
                            Spacer(Modifier.height(2.dp))
                            Text(
                                meta?.intro?.takeIf { it.isNotBlank() } ?: "选一选，生成一张专属人格卡（只影响人格设定，不改聊天记录）",
                                fontSize = 10.5.sp,
                                lineHeight = 15.sp,
                                color = colors.muted,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            "关闭",
                            fontSize = 12.sp,
                            color = colors.muted,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !submitting) { onDismiss() }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    }
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        when {
                            loading -> Column(
                                Modifier.fillMaxSize(),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                CircularProgressIndicator(color = colors.accent, modifier = Modifier.size(26.dp))
                                Spacer(Modifier.height(10.dp))
                                Text("正在读取题库…", fontSize = 12.sp, color = colors.muted)
                            }
                            meta == null -> Column(
                                Modifier.fillMaxSize().padding(24.dp),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text(loadError ?: "题库加载失败", fontSize = 12.5.sp, color = colors.danger)
                                Spacer(Modifier.height(10.dp))
                                Text(
                                    "重试",
                                    fontSize = 13.sp,
                                    color = colors.accent,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable { reload += 1 }
                                        .padding(horizontal = 14.dp, vertical = 7.dp),
                                )
                            }
                            else -> {
                                val current = meta!!
                                Column(
                                    Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                                ) {
                                    val modes = current.resolvedModes()
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        modes.forEach { item ->
                                            val count = if (item.count > 0) item.count else current.questionsFor(item.id).size
                                            ChoiceChip(
                                                label = item.label + (if (count > 0) " · " + count + " 题" else ""),
                                                selected = mode == item.id,
                                                enabled = !submitting,
                                            ) {
                                                mode = item.id
                                                submitError = null
                                                attempted = false
                                            }
                                        }
                                    }
                                    val desc = current.modeDescription(mode)
                                    if (desc.isNotBlank()) {
                                        Spacer(Modifier.height(6.dp))
                                        Text(desc, fontSize = 10.5.sp, color = colors.muted, lineHeight = 15.sp)
                                    }
                                    Spacer(Modifier.height(14.dp))

                                    FieldLabel("对方的名字", "必填，最多 24 字；名字不在题里单独填")
                                    Spacer(Modifier.height(6.dp))
                                    OutlinedTextField(
                                        value = name,
                                        onValueChange = { value ->
                                            name = value.take(24)
                                            submitError = null
                                        },
                                        singleLine = true,
                                        enabled = !submitting,
                                        placeholder = { Text("比如：小满", fontSize = 12.sp) },
                                        shape = RoundedCornerShape(12.dp),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                    Spacer(Modifier.height(14.dp))

                                    visibleQuestions.forEachIndexed { index, question ->
                                        QuizQuestionCard(
                                            question = question,
                                            answer = answers[question.id] ?: PersonaQuizAnswer(),
                                            enabled = !submitting,
                                        ) { next ->
                                            answers = answers + (question.id to next)
                                            submitError = null
                                        }
                                        if (index < visibleQuestions.lastIndex) Spacer(Modifier.height(10.dp))
                                    }
                                    Spacer(Modifier.height(10.dp))
                                }
                            }
                        }
                    }
                    // 底部操作栏
                    if (meta != null && !loading) {
                        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                            if (shownError != null) {
                                Text(
                                    shownError,
                                    fontSize = 11.sp,
                                    color = colors.danger,
                                    lineHeight = 15.sp,
                                    modifier = Modifier.padding(bottom = 4.dp),
                                )
                            }
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "共 " + visibleQuestions.size + " 题",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = { if (!submitting) onDismiss() }) { Text("取消") }
                                TextButton(
                                    enabled = !submitting,
                                    onClick = {
                                        val current = meta ?: return@TextButton
                                        submitError = null
                                        attempted = true
                                        val error = validatePersonaQuizInput(current, mode, name, answers)
                                        if (error != null) {
                                            submitError = error
                                            return@TextButton
                                        }
                                        submitting = true
                                        scope.launch {
                                            client.generatePersona(mode, name, answers, current)
                                                .onSuccess { result ->
                                                    submitting = false
                                                    onGenerated(result)
                                                    onDismiss()
                                                }
                                                .onFailure { failure ->
                                                    submitting = false
                                                    submitError = failure.message ?: "生成失败，请稍后再试"
                                                }
                                        }
                                    },
                                ) {
                                    Text(
                                        if (submitting) "生成中…" else "生成人格卡",
                                        color = if (submitting) colors.muted else colors.accent,
                                        fontWeight = FontWeight.SemiBold,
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
private fun QuizQuestionCard(
    question: PersonaQuizQuestion,
    answer: PersonaQuizAnswer,
    enabled: Boolean,
    onAnswer: (PersonaQuizAnswer) -> Unit,
) {
    val colors = WhaleColors.current
    val limit = when {
        question.multi && question.maxSelect > 0 -> question.maxSelect
        question.multi -> Int.MAX_VALUE
        else -> 1
    }
    Surface(color = colors.surface, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                Text(
                    question.title,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.text,
                    lineHeight = 18.sp,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.widthIn(min = 6.dp))
                val badge = when {
                    question.multi && question.maxSelect > 0 -> "多选 ≤" + question.maxSelect
                    question.multi -> "多选"
                    else -> "单选"
                }
                Text(
                    badge,
                    fontSize = 9.sp,
                    color = colors.accent,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(colors.accent.copy(alpha = 0.12f))
                        .padding(horizontal = 4.dp, vertical = 1.5.dp),
                )
            }
            if (question.hint.isNotBlank()) {
                Spacer(Modifier.height(3.dp))
                Text(question.hint, fontSize = 10.5.sp, color = colors.muted, lineHeight = 15.sp)
            }
            if (question.options.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                question.options.chunked(2).forEach { rowOptions ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        rowOptions.forEach { option ->
                            val selected = option.id in answer.selected
                            Surface(
                                color = if (selected) colors.accent else colors.surface2,
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(10.dp))
                                    .clickable(enabled = enabled) {
                                        val nextSelected = if (question.multi) {
                                            if (selected) {
                                                answer.selected - option.id
                                            } else if (answer.selected.size < limit) {
                                                answer.selected + option.id
                                            } else {
                                                answer.selected
                                            }
                                        } else {
                                            if (selected) emptyList() else listOf(option.id)
                                        }
                                        onAnswer(answer.copy(selected = nextSelected))
                                    },
                            ) {
                                Text(
                                    option.label,
                                    fontSize = 12.sp,
                                    lineHeight = 16.sp,
                                    color = if (selected) Color.White else colors.text,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                )
                            }
                        }
                        if (rowOptions.size == 1) Spacer(Modifier.weight(1f))
                    }
                    Spacer(Modifier.height(6.dp))
                }
            }
            if (question.allowCustom) {
                Spacer(Modifier.height(2.dp))
                OutlinedTextField(
                    value = answer.custom,
                    onValueChange = { value -> onAnswer(answer.copy(custom = value.take(60))) },
                    singleLine = true,
                    enabled = enabled,
                    placeholder = {
                        Text(question.customPlaceholder.ifBlank { "其他（自己写）" }, fontSize = 11.5.sp)
                    },
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}
