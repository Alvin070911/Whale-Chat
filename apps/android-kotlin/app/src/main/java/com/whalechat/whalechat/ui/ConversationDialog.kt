package com.whalechat.whalechat.ui

import android.content.Context
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.ConversationDraft
import com.whalechat.whalechat.protocol.ConversationInfo
import com.whalechat.whalechat.protocol.ConversationLanguages
import com.whalechat.whalechat.protocol.PERSONA_MAX
import com.whalechat.whalechat.protocol.PersonaQuizResult
import com.whalechat.whalechat.protocol.RELATIONSHIP_MAX
import com.whalechat.whalechat.protocol.RELATIONSHIP_PRESETS
import com.whalechat.whalechat.protocol.effectiveLanguage
import com.whalechat.whalechat.ui.deco.AvatarPhoto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 新建 / 编辑 AI 会话的统一弹窗（v1.4 契约 1、6；Home 会话列表与 MainActivity 聊天信息页共用）：
 * 名字、关系（预设 + 自定义）、对方语言、自动翻译、头像（选图先 /upload）、人格卡（上传 .md / 参考模板 / 保存模板 / 人格选择题 / 可编辑文本）。
 * 创建走 space conversation.create；编辑走 space conversation.update。
 */
@Composable
internal fun ConversationDialog(
    client: WhaleClient,
    initial: ConversationInfo?,
    onDismiss: () -> Unit,
) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val deco by client.deco.collectAsState()
    val editing = initial != null
    var title by remember { mutableStateOf(initial?.title ?: "") }
    var persona by remember { mutableStateOf(initial?.persona ?: "") }
    var language by remember { mutableStateOf(initial?.effectiveLanguage() ?: ConversationLanguages.DEFAULT) }
    var relationship by remember { mutableStateOf(initial?.relationship ?: "") }
    var relationCustom by remember {
        mutableStateOf(
            initial != null && initial.relationship.isNotBlank() && initial.relationship.trim() !in RELATIONSHIP_PRESETS,
        )
    }
    var autoTranslate by remember { mutableStateOf(initial?.autoTranslate ?: true) }
    var avatarMediaId by remember { mutableStateOf(initial?.avatarMediaId ?: "") }
    var role by remember { mutableStateOf(initial?.role ?: "") }
    var avatarBusy by remember { mutableStateOf(false) }
    var avatarError by remember { mutableStateOf<String?>(null) }
    var submitting by remember { mutableStateOf(false) }

    // 头像：选图 → 居中裁 256 方图 → 先 /upload 拿 mediaId → 创建 / 保存时带 avatarMediaId
    val avatarPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            avatarError = null
            avatarBusy = true
            scope.launch {
                val outcome = withContext(Dispatchers.IO) {
                    runCatching {
                        val bytes = cropSquareJpeg(context, uri) ?: throw IllegalStateException("读取图片失败")
                        if (bytes.isEmpty()) throw IllegalStateException("图片是空的")
                        client.upload(bytes, "avatar.jpg", "image/jpeg")
                    }
                }
                outcome.onSuccess { mediaId ->
                    avatarMediaId = mediaId
                    avatarBusy = false
                }.onFailure { failure ->
                    avatarBusy = false
                    avatarError = "头像上传失败：" + (failure.message ?: "")
                }
            }
        }
    }

    fun submit() {
        if (avatarBusy || submitting) return
        submitting = true
        val draft = ConversationDraft(
            title = title,
            role = role,
            persona = persona,
            language = language,
            relationship = relationship,
            avatarMediaId = avatarMediaId,
            autoTranslate = autoTranslate,
        )
        if (editing) {
            client.updateConversation(initial.id, draft)
        } else {
            client.createConversation(draft)
        }
        submitting = false
        onDismiss()
    }

    Dialog(
        onDismissRequest = { if (!avatarBusy && !submitting) onDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 12.dp, vertical = 18.dp),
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
                                if (editing) "对话设置" else "新建 AI 会话",
                                fontSize = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.text,
                            )
                            Spacer(Modifier.height(2.dp))
                            Text(
                                if (editing) "只影响这个 AI 对话；保存后下一条消息生效" else "给这个对话单独设人格、关系、语言和头像",
                                fontSize = 10.5.sp,
                                color = colors.muted,
                            )
                        }
                        Text(
                            "关闭",
                            fontSize = 12.sp,
                            color = colors.muted,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !avatarBusy && !submitting) { onDismiss() }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    }

                    Column(
                        Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                    ) {
                        // 名字
                        FieldLabel("名字", "会话列表里显示的名字，留空用「AI 会话」")
                        Spacer(Modifier.height(6.dp))
                        OutlinedTextField(
                            value = title,
                            onValueChange = { title = it.take(30) },
                            singleLine = true,
                            enabled = !submitting,
                            placeholder = { Text("比如：小满", fontSize = 12.sp) },
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Spacer(Modifier.height(14.dp))

                        // 关系：预设快捷 + 自定义
                        FieldLabel("关系", "名字右边的蓝色小方牌；留空不显示")
                        Spacer(Modifier.height(6.dp))
                        (RELATIONSHIP_PRESETS + "自定义").chunked(4).forEach { rowItems ->
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                rowItems.forEach { label ->
                                    val custom = label == "自定义"
                                    val selected = if (custom) relationCustom else (!relationCustom && relationship == label)
                                    ChoiceChip(
                                        label = label,
                                        selected = selected,
                                        enabled = !submitting,
                                        modifier = Modifier.weight(1f),
                                    ) {
                                        if (custom) {
                                            relationCustom = true
                                            if (relationship.trim() in RELATIONSHIP_PRESETS) relationship = ""
                                        } else {
                                            relationCustom = false
                                            relationship = label
                                        }
                                    }
                                }
                                repeat(4 - rowItems.size) { Spacer(Modifier.weight(1f)) }
                            }
                            Spacer(Modifier.height(6.dp))
                        }
                        if (relationCustom) {
                            OutlinedTextField(
                                value = relationship,
                                onValueChange = { relationship = it.take(RELATIONSHIP_MAX) },
                                singleLine = true,
                                enabled = !submitting,
                                label = { Text("自定义关系（最多 12 字）", fontSize = 11.sp) },
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(6.dp))
                        }
                        Spacer(Modifier.height(8.dp))

                        // 对方使用语言
                        FieldLabel("对方使用语言", "AI 用这种语言回复；非中文时自动翻译成中文显示在原文下方")
                        Spacer(Modifier.height(6.dp))
                        ConversationLanguages.all.chunked(4).forEach { rowItems ->
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                rowItems.forEach { item ->
                                    ChoiceChip(
                                        label = item.native,
                                        selected = language == item.code,
                                        enabled = !submitting,
                                        modifier = Modifier.weight(1f),
                                    ) {
                                        language = item.code
                                    }
                                }
                            }
                            Spacer(Modifier.height(6.dp))
                        }

                        // 自动翻译：中文时禁用
                        Surface(color = colors.surface, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
                            Row(
                                Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text("自动翻译", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = colors.text)
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        when {
                                            language == ConversationLanguages.DEFAULT -> "中文对话不需要翻译"
                                            autoTranslate -> "新消息自动翻译显示在原文气泡下方（原文保留）"
                                            else -> "已关闭自动翻译；仍可长按消息手动翻译"
                                        },
                                        fontSize = 10.sp,
                                        lineHeight = 14.sp,
                                        color = colors.muted,
                                    )
                                }
                                Switch(
                                    checked = if (language == ConversationLanguages.DEFAULT) true else autoTranslate,
                                    onCheckedChange = { autoTranslate = it },
                                    enabled = language != ConversationLanguages.DEFAULT && !submitting,
                                    modifier = Modifier.padding(start = 8.dp),
                                )
                            }
                        }
                        Spacer(Modifier.height(14.dp))

                        // 对方头像：本对话专属，优先于全局大肥鱼头像
                        FieldLabel("对方头像", "本对话专属头像；不选则沿用全局大肥鱼头像")
                        Spacer(Modifier.height(6.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val globalAvatar = deco?.avatars?.get("dsh")?.takeIf { it.isNotBlank() }
                            val previewId = avatarMediaId.takeIf { it.isNotBlank() } ?: globalAvatar
                            if (previewId != null) {
                                AvatarPhoto(
                                    url = client.mediaUrl(previewId),
                                    token = client.authHeader(),
                                    size = 52.dp,
                                    shape = RoundedCornerShape(14.dp),
                                )
                            } else {
                                Box(
                                    Modifier.size(52.dp).clip(RoundedCornerShape(14.dp)).background(colors.ai),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    WhaleIcon(size = 26.dp, color = colors.accent)
                                }
                            }
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    if (avatarMediaId.isNotBlank()) "已选本对话专属头像" else "沿用全局大肥鱼头像",
                                    fontSize = 12.sp,
                                    color = colors.text,
                                )
                                Spacer(Modifier.height(6.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    ToolButton(
                                        label = if (avatarBusy) "上传中…" else if (avatarMediaId.isNotBlank()) "换一张" else "选择图片",
                                        enabled = !avatarBusy && !submitting,
                                    ) { avatarPicker.launch("image/*") }
                                    if (avatarMediaId.isNotBlank()) {
                                        ToolButton("恢复全局", enabled = !avatarBusy && !submitting) { avatarMediaId = "" }
                                    }
                                }
                                if (avatarError != null) {
                                    Spacer(Modifier.height(4.dp))
                                    Text(avatarError!!, fontSize = 10.sp, color = colors.danger, lineHeight = 14.sp)
                                }
                            }
                        }
                        Spacer(Modifier.height(14.dp))

                        // 人格卡（上传 .md / 参考模板 / 保存模板 / 人格选择题 / 可编辑文本）
                        PersonaEditor(
                            client = client,
                            persona = persona,
                            onPersonaChange = { persona = it },
                            quizName = { title.trim() },
                            quizRelationship = { relationship.trim() },
                            onQuizGenerated = { result ->
                                persona = result.markdown.take(PERSONA_MAX)
                                if (result.relationship.isNotBlank()) {
                                    val next = result.relationship.trim().take(RELATIONSHIP_MAX)
                                    relationship = next
                                    relationCustom = next !in RELATIONSHIP_PRESETS
                                }
                                if (result.name.isNotBlank()) title = result.name.trim().take(24)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Spacer(Modifier.height(14.dp))

                        // 编辑时保留旧版短人设（role）兼容
                        if (editing) {
                            FieldLabel("旧版短人设（兼容）", "每轮追加的短设定；新对话建议写在上面的完整人格卡里")
                            Spacer(Modifier.height(6.dp))
                            OutlinedTextField(
                                value = role,
                                onValueChange = { role = it.take(1000) },
                                enabled = !submitting,
                                modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp, max = 120.dp),
                                textStyle = TextStyle(fontSize = 11.5.sp, lineHeight = 16.sp),
                                placeholder = { Text("可留空（跟随人格卡 / 全局人格）", fontSize = 11.sp) },
                                shape = RoundedCornerShape(12.dp),
                            )
                            Spacer(Modifier.height(14.dp))
                        }
                        Spacer(Modifier.height(6.dp))
                    }

                    // 底部按钮
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            when {
                                avatarBusy -> "头像上传中…"
                                editing -> "保存后下一条消息生效"
                                else -> "创建后可在「聊天信息 → 对话设置」里继续改"
                            },
                            fontSize = 10.sp,
                            color = colors.muted,
                            maxLines = 2,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { if (!avatarBusy && !submitting) onDismiss() }) { Text("取消") }
                        TextButton(enabled = !avatarBusy && !submitting, onClick = { submit() }) {
                            Text(
                                if (editing) "保存" else "创建",
                                color = if (avatarBusy || submitting) colors.muted else colors.accent,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
        }
    }
}

/** 全局人格编辑（保留原入口，升级为原始 Markdown 编辑器 + 导入 / 参考模板 / 人格选择题）。 */
@Composable
internal fun GlobalPersonaDialog(client: WhaleClient, onDismiss: () -> Unit) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var text by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        // 读全局人格（47801 /persona）；读取失败就给空白编辑器，仍可粘贴 / 选择题生成
        val current = client.persona()
        if (current.isNotBlank()) text = current.take(PERSONA_MAX)
        loading = false
    }

    Dialog(onDismissRequest = { if (!saving) onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(
            Modifier.fillMaxSize().imePadding().padding(horizontal = 12.dp, vertical = 18.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = colors.bg,
                modifier = Modifier.fillMaxWidth().fillMaxHeight(0.93f),
            ) {
                Column(Modifier.fillMaxSize()) {
                    Row(
                        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("全局人格", fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
                            Spacer(Modifier.height(2.dp))
                            Text(
                                "所有「跟随全局」的 AI 会话共用；保存后新消息按新人格来",
                                fontSize = 10.5.sp,
                                color = colors.muted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            "关闭",
                            fontSize = 12.sp,
                            color = colors.muted,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !saving) { onDismiss() }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    }
                    if (loading) {
                        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                CircularProgressIndicator(color = colors.accent, modifier = Modifier.size(26.dp))
                                Spacer(Modifier.height(10.dp))
                                Text("正在读取全局人格…", fontSize = 12.sp, color = colors.muted)
                            }
                        }
                    } else {
                        Column(
                            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                        ) {
                            PersonaEditor(
                                client = client,
                                persona = text,
                                onPersonaChange = { text = it },
                                quizName = { "大肥鱼" },
                                quizRelationship = { "" },
                                onQuizGenerated = { result -> text = result.markdown.take(PERSONA_MAX) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(8.dp))
                            Text(
                                "留空保存 = 移除全局人格，改用插件默认人格。",
                                fontSize = 10.sp,
                                color = colors.muted,
                                lineHeight = 14.sp,
                            )
                            Spacer(Modifier.height(8.dp))
                        }
                        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                            if (error != null) {
                                Text(
                                    error ?: "",
                                    fontSize = 11.sp,
                                    color = colors.danger,
                                    modifier = Modifier.padding(bottom = 4.dp),
                                )
                            }
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                                TextButton(onClick = { if (!saving) onDismiss() }) { Text("取消") }
                                TextButton(
                                    enabled = !saving,
                                    onClick = {
                                        saving = true
                                        error = null
                                        val next = text
                                        scope.launch {
                                            client.savePersonaNow(next)
                                                .onSuccess {
                                                    saving = false
                                                    Toast.makeText(context, "人格已保存，新会话立刻生效", Toast.LENGTH_SHORT).show()
                                                    onDismiss()
                                                }
                                                .onFailure { failure ->
                                                    saving = false
                                                    error = "保存失败：" + (failure.message ?: "")
                                                }
                                        }
                                    },
                                ) {
                                    Text(
                                        if (saving) "保存中…" else "保存",
                                        color = if (saving) colors.muted else colors.accent,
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

/** 参考人格卡预览 / 下载：GET /persona/template（Media 47801，Bearer）原始 Markdown。 */
@Composable
internal fun PersonaReferenceDialog(
    client: WhaleClient,
    onDismiss: () -> Unit,
    onUseAsTemplate: ((String) -> Unit)? = null,
) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    var markdown by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableStateOf(0) }
    var note by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(reload) {
        loading = true
        error = null
        client.personaTemplate()
            .onSuccess { markdown = it; loading = false }
            .onFailure { error = it.message ?: "读取失败"; loading = false }
    }

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(
            Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = colors.bg,
                modifier = Modifier.fillMaxWidth().fillMaxHeight(0.9f),
            ) {
                Column(Modifier.fillMaxSize()) {
                    Row(
                        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("人格卡参考模板", fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
                            Spacer(Modifier.height(2.dp))
                            Text(
                                "示例人格卡，可直接用作模板、复制或保存到下载目录",
                                fontSize = 10.5.sp,
                                color = colors.muted,
                            )
                        }
                        Text(
                            "关闭",
                            fontSize = 12.sp,
                            color = colors.muted,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { onDismiss() }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    }
                    Box(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp)) {
                        val body = markdown
                        when {
                            loading -> Column(
                                Modifier.fillMaxSize(),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                CircularProgressIndicator(color = colors.accent, modifier = Modifier.size(26.dp))
                                Spacer(Modifier.height(10.dp))
                                Text("正在读取参考模板…", fontSize = 12.sp, color = colors.muted)
                            }
                            body == null -> Column(
                                Modifier.fillMaxSize(),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text(error ?: "读取失败", fontSize = 12.5.sp, color = colors.danger)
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
                            else -> Surface(
                                color = colors.surface,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                Text(
                                    body,
                                    fontSize = 11.5.sp,
                                    lineHeight = 17.sp,
                                    color = colors.text,
                                    modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(12.dp),
                                )
                            }
                        }
                    }
                    if (markdown != null) {
                        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                            if (note != null) {
                                Text(
                                    note ?: "",
                                    fontSize = 10.5.sp,
                                    color = colors.muted,
                                    lineHeight = 14.sp,
                                    modifier = Modifier.padding(bottom = 6.dp),
                                )
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                ToolButton("复制文本") {
                                    val body = markdown ?: return@ToolButton
                                    copyTextToClipboard(context, "人格卡参考模板", body)
                                    note = "已复制到剪贴板"
                                }
                                ToolButton("保存到下载") {
                                    val body = markdown ?: return@ToolButton
                                    val path = saveTextToDownloads(context, "whalechat-persona-reference.md", body)
                                    note = if (path != null) "已保存到 " + path else "保存失败"
                                }
                                if (onUseAsTemplate != null) {
                                    ToolButton("用作模板") {
                                        val body = markdown ?: return@ToolButton
                                        onUseAsTemplate(body)
                                        onDismiss()
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * 人格卡编辑区（新建 / 编辑会话与全局人格共用）：
 * 上传 .md、查看参考模板、保存模板到下载、人格选择题、可编辑 / 粘贴文本区。
 */
@Composable
private fun PersonaEditor(
    client: WhaleClient,
    persona: String,
    onPersonaChange: (String) -> Unit,
    quizName: () -> String,
    quizRelationship: () -> String,
    onQuizGenerated: (PersonaQuizResult) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var referenceOpen by remember { mutableStateOf(false) }
    var quizOpen by remember { mutableStateOf(false) }
    var templateBusy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var messageIsError by remember { mutableStateOf(false) }

    fun notify(text: String, error: Boolean = false) {
        message = text
        messageIsError = error
    }

    val personaPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            scope.launch {
                val result = withContext(Dispatchers.IO) {
                    runCatching { readPersonaFile(context, uri) }
                }
                result.onSuccess { (name, content) ->
                    val next = content.take(PERSONA_MAX)
                    onPersonaChange(next)
                    notify("已载入 " + name + "（" + next.length + " 字），可继续修改")
                }.onFailure { failure ->
                    notify("读取人格卡失败：" + (failure.message ?: ""), error = true)
                }
            }
        }
    }

    Column(modifier) {
        FieldLabel("人格卡", "完整替换全局人格；留空 = 跟随全局人格")
        Spacer(Modifier.height(6.dp))
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ToolButton("上传 .md") { personaPicker.launch("*/*") }
            ToolButton("参考模板") { referenceOpen = true }
            ToolButton(if (templateBusy) "获取中…" else "保存模板", enabled = !templateBusy) {
                templateBusy = true
                scope.launch {
                    client.personaTemplate()
                        .onSuccess { text ->
                            val path = saveTextToDownloads(context, "whalechat-persona-reference.md", text)
                            copyTextToClipboard(context, "人格卡参考模板", text)
                            templateBusy = false
                            notify(
                                if (path != null) "参考模板已保存到 " + path + "，并复制到剪贴板" else "参考模板已复制到剪贴板",
                            )
                        }
                        .onFailure { failure ->
                            templateBusy = false
                            notify("获取参考模板失败：" + (failure.message ?: ""), error = true)
                        }
                }
            }
            ToolButton("人格选择题") { quizOpen = true }
        }
        Spacer(Modifier.height(6.dp))
        OutlinedTextField(
            value = persona,
            onValueChange = { onPersonaChange(it.take(PERSONA_MAX)) },
            modifier = Modifier.fillMaxWidth().heightIn(min = 132.dp, max = 230.dp),
            textStyle = TextStyle(fontSize = 11.5.sp, lineHeight = 16.sp),
            placeholder = {
                Text(
                    "点上面按钮生成，或上传 .md / 直接粘贴人格卡 Markdown。留空 = 跟随全局人格。",
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                )
            },
            shape = RoundedCornerShape(12.dp),
        )
        Spacer(Modifier.height(4.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            val note = message
            if (note != null) {
                Text(
                    note,
                    fontSize = 10.sp,
                    lineHeight = 14.sp,
                    color = if (messageIsError) colors.danger else colors.muted,
                    modifier = Modifier.weight(1f),
                )
            } else {
                Spacer(Modifier.weight(1f))
            }
            Text(
                persona.length.toString() + " / " + PERSONA_MAX,
                fontSize = 9.5.sp,
                color = colors.muted,
                modifier = Modifier.padding(start = 6.dp),
            )
        }
    }

    if (referenceOpen) {
        PersonaReferenceDialog(
            client = client,
            onDismiss = { referenceOpen = false },
            onUseAsTemplate = { text ->
                onPersonaChange(text.take(PERSONA_MAX))
                notify("已载入参考模板，可继续修改；也可以点「人格选择题」重新生成")
            },
        )
    }
    if (quizOpen) {
        PersonaQuizDialog(
            client = client,
            initialName = quizName(),
            initialRelationship = quizRelationship(),
            onDismiss = { quizOpen = false },
            onGenerated = { result ->
                onQuizGenerated(result)
                notify(
                    "已生成人格卡" + (if (result.filename.isNotBlank()) "：" + result.filename else "") +
                        "（" + result.markdown.length + " 字），记得保存",
                )
            },
        )
    }
}

/** 从 content:// 读人格卡文本：返回（文件名, 内容）；限制 512KB，去 BOM。 */
private fun readPersonaFile(context: Context, uri: Uri): Pair<String, String> {
    val name = runCatching {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (index >= 0 && !cursor.isNull(index)) cursor.getString(index) else null
            } else {
                null
            }
        }
    }.getOrNull()?.takeIf { it.isNotBlank() }
        ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
        ?: "人格卡.md"
    val bytes = context.contentResolver.openInputStream(uri)?.use { input ->
        val buffer = java.io.ByteArrayOutputStream()
        val chunk = ByteArray(8192)
        var total = 0
        while (true) {
            val read = input.read(chunk)
            if (read <= 0) break
            total += read
            if (total > 512 * 1024) throw IllegalStateException("文件太大（最多 512 KB）")
            buffer.write(chunk, 0, read)
        }
        buffer.toByteArray()
    } ?: throw IllegalStateException("读不到文件")
    val content = String(bytes, Charsets.UTF_8).trimStart('\uFEFF')
    if (content.isBlank()) throw IllegalStateException("文件是空的")
    return name to content
}

/** 保存模板到下载目录（MediaStore Downloads；失败退回应用外置下载目录）；返回给用户看的位置。 */
private fun saveTextToDownloads(context: Context, filename: String, text: String): String? {
    val bytes = text.toByteArray(Charsets.UTF_8)
    runCatching {
        val values = android.content.ContentValues().apply {
            put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, filename)
            put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "text/markdown")
            put(
                android.provider.MediaStore.MediaColumns.RELATIVE_PATH,
                android.os.Environment.DIRECTORY_DOWNLOADS + "/WhaleChat",
            )
        }
        val uri = context.contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        if (uri != null) {
            context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
            return "下载/WhaleChat/" + filename
        }
    }
    return runCatching {
        val dir = java.io.File(context.getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS), "WhaleChat")
        dir.mkdirs()
        val file = java.io.File(dir, filename)
        file.writeBytes(bytes)
        file.absolutePath
    }.getOrNull()
}

private fun copyTextToClipboard(context: Context, label: String, text: String) {
    runCatching {
        val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? android.content.ClipboardManager ?: return
        manager.setPrimaryClip(android.content.ClipData.newPlainText(label, text))
    }
}
