package com.whalechat.whalechat.ui

import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.DEEPSEEK_DEFAULT_BASE_URL
import com.whalechat.whalechat.protocol.DEEPSEEK_DEFAULT_MODEL
import com.whalechat.whalechat.protocol.DeepSeekTestOutcome
import com.whalechat.whalechat.protocol.TRANSLATION_PROVIDER_DEEPSEEK
import com.whalechat.whalechat.protocol.TRANSLATION_PROVIDER_DSH
import com.whalechat.whalechat.protocol.clearDeepseekKeyPatch
import com.whalechat.whalechat.protocol.deepSeekTestSuccessText
import com.whalechat.whalechat.protocol.deepseekSaveAndSelectPatch
import com.whalechat.whalechat.protocol.normalizeDeepseekBaseUrl
import com.whalechat.whalechat.protocol.normalizeDeepseekModel
import com.whalechat.whalechat.protocol.parseTranslationProviderState
import com.whalechat.whalechat.protocol.translationProviderPatch
import com.whalechat.whalechat.protocol.validateDeepSeekInput
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * 设置页「翻译来源」区块（v1.4 新需求）：
 * - 插件桥接 DSH（默认）：走主机上的 DSH 插件，不需要额外密钥；
 * - DeepSeek API 密钥：主机直连 DeepSeek，不需要插件在线；密钥只保存在电脑，手机只显示是否已保存和末 4 位。
 * 读取/保存走现有 space prefs.get/prefs.set/prefs.state，不受「跟随电脑端设置」开关影响；
 * 测试连接走 Media 47801 POST /translate/test（Bearer）。
 */
@Composable
internal fun TranslationProviderSection(client: WhaleClient) {
    val colors = WhaleColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val space by client.space.collectAsState()

    // 只保留最近一次 prefs.* 帧里的 prefs（别被 list 等其它 space 回包冲掉）
    var prefs by remember { mutableStateOf<JsonObject?>(null) }

    val state = parseTranslationProviderState(prefs)
    val savedHasKey = state.deepseek.hasKey
    val keyHint = state.deepseek.keyHint

    // 本页乐观状态：选中项、输入中的新密钥、地址/模型草稿
    var selectedProvider by remember { mutableStateOf(state.provider) }
    var typedKey by remember { mutableStateOf("") }
    var showKey by remember { mutableStateOf(false) }
    var baseUrl by remember { mutableStateOf(state.deepseek.baseUrl) }
    var model by remember { mutableStateOf(state.deepseek.model) }
    var baseDirty by remember { mutableStateOf(false) }
    var modelDirty by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var testMessage by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf<Boolean?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var noticeIsError by remember { mutableStateOf(false) }

    // 读取主机 prefs：prefs.get / prefs.set / prefs.state 都更新；保存失败显示错误
    LaunchedEffect(space) {
        val body = space?.body ?: return@LaunchedEffect
        val op = (body["op"] as? JsonPrimitive)?.contentOrNull
        if (op == "prefs.get" || op == "prefs.set" || op == "prefs.state") {
            val payload = body["payload"] as? JsonObject
            val next = payload?.get("prefs") as? JsonObject
            if (next != null) prefs = next
            val error = (payload?.get("error") as? JsonPrimitive)?.contentOrNull
            if (op == "prefs.set" && !error.isNullOrBlank()) {
                notice = "保存失败：" + error
                noticeIsError = true
            }
        }
    }
    LaunchedEffect(Unit) { client.sendSpace("prefs.get") }

    // 主机状态变化：同步来源；地址/模型只在用户没改过时跟随，别覆盖正在输入的草稿
    LaunchedEffect(state.provider) { selectedProvider = state.provider }
    LaunchedEffect(state.deepseek.baseUrl) { if (!baseDirty) baseUrl = state.deepseek.baseUrl }
    LaunchedEffect(state.deepseek.model) { if (!modelDirty) model = state.deepseek.model }

    fun selectDsh() {
        selectedProvider = TRANSLATION_PROVIDER_DSH
        testMessage = null
        testOk = null
        notice = null
        noticeIsError = false
        if (state.provider != TRANSLATION_PROVIDER_DSH) {
            client.sendSpace("prefs.set", translationProviderPatch(TRANSLATION_PROVIDER_DSH))
            notice = "已切换为插件桥接 DSH"
        }
    }

    fun selectDeepSeek() {
        selectedProvider = TRANSLATION_PROVIDER_DEEPSEEK
        testMessage = null
        testOk = null
        notice = null
        noticeIsError = false
        // 只有电脑上已经保存过密钥才立刻切换来源；没密钥时等「保存密钥」一并提交，避免不可用状态
        if (savedHasKey && state.provider != TRANSLATION_PROVIDER_DEEPSEEK) {
            client.sendSpace("prefs.set", translationProviderPatch(TRANSLATION_PROVIDER_DEEPSEEK))
            notice = "已切换为 DeepSeek API 密钥翻译"
        }
    }

    fun saveDeepSeek() {
        if (testing) return
        val error = validateDeepSeekInput(typedKey, savedHasKey, baseUrl)
        if (error != null) {
            notice = error
            noticeIsError = true
            return
        }
        val key = typedKey.trim()
        val cleanBase = normalizeDeepseekBaseUrl(baseUrl)
        val cleanModel = normalizeDeepseekModel(model)
        client.sendSpace("prefs.set", deepseekSaveAndSelectPatch(apiKey = key.ifEmpty { null }, baseUrl = cleanBase, model = cleanModel))
        typedKey = ""
        showKey = false
        baseUrl = cleanBase
        model = cleanModel
        baseDirty = false
        modelDirty = false
        selectedProvider = TRANSLATION_PROVIDER_DEEPSEEK
        testMessage = null
        testOk = null
        notice = if (key.isNotEmpty()) {
            "已保存密钥并切换到 DeepSeek 翻译（密钥只保存在电脑，手机只显示末 4 位）"
        } else {
            "已保存 DeepSeek 设置并切换为 DeepSeek 翻译"
        }
        noticeIsError = false
    }

    fun clearDeepSeek() {
        if (testing) return
        typedKey = ""
        showKey = false
        testMessage = null
        testOk = null
        selectedProvider = TRANSLATION_PROVIDER_DSH
        client.sendSpace("prefs.set", clearDeepseekKeyPatch(switchToDsh = true))
        notice = "已清除电脑上保存的 DeepSeek 密钥，翻译来源切回插件桥接 DSH"
        noticeIsError = false
    }

    fun testDeepSeek() {
        if (testing) return
        val error = validateDeepSeekInput(typedKey, savedHasKey, baseUrl)
        if (error != null) {
            testOk = false
            testMessage = error
            notice = null
            return
        }
        testing = true
        testMessage = null
        testOk = null
        notice = null
        noticeIsError = false
        val key = typedKey.trim().ifEmpty { null }
        val typedBase = baseUrl.trim().ifEmpty { null }
        val typedModel = model.trim().ifEmpty { null }
        scope.launch {
            client.testDeepSeekConnection(apiKey = key, baseUrl = typedBase, model = typedModel)
                .onSuccess { outcome ->
                    when (outcome) {
                        is DeepSeekTestOutcome.Success -> {
                            testOk = true
                            testMessage = deepSeekTestSuccessText(outcome.result)
                            Toast.makeText(context, testMessage, Toast.LENGTH_SHORT).show()
                        }
                        is DeepSeekTestOutcome.Failure -> {
                            testOk = false
                            testMessage = outcome.error
                            Toast.makeText(context, "连接失败：" + outcome.error, Toast.LENGTH_LONG).show()
                        }
                    }
                }
                .onFailure { failure ->
                    testOk = false
                    testMessage = "无法连接电脑：" + (failure.message ?: "网络错误")
                    Toast.makeText(context, testMessage, Toast.LENGTH_LONG).show()
                }
            testing = false
        }
    }

    val warning = Color(0xFFD97706)
    val success = Color(0xFF1F9D55)

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("翻译来源", fontSize = 12.sp, color = colors.muted)
        Text(
            "译文只显示在气泡下方给自己看，不发给 AI、不进聊天记录。这里选择由谁来做翻译：",
            fontSize = 10.5.sp,
            lineHeight = 15.sp,
            color = colors.muted,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ProviderOptionCard(
                title = "插件桥接 DSH",
                desc = "走 DSH 插件当前模型，不用额外密钥；需要 DSH 与插件在线。",
                selected = selectedProvider == TRANSLATION_PROVIDER_DSH,
                modifier = Modifier.weight(1f),
            ) { selectDsh() }
            ProviderOptionCard(
                title = "DeepSeek API 密钥",
                desc = "主机直接调用 DeepSeek；不需要 DSH 插件在线，只把待译文本发出去。",
                selected = selectedProvider == TRANSLATION_PROVIDER_DEEPSEEK,
                modifier = Modifier.weight(1f),
            ) { selectDeepSeek() }
        }

        if (selectedProvider == TRANSLATION_PROVIDER_DSH) {
            Text(
                "由电脑上的 DSH 插件执行翻译；需要 DSH 与插件在线。插件离线时可改选 DeepSeek API 密钥。",
                fontSize = 10.5.sp,
                lineHeight = 15.sp,
                color = colors.muted,
            )
            val dshNotice = notice
            if (dshNotice != null) {
                Text(
                    dshNotice,
                    fontSize = 10.5.sp,
                    lineHeight = 14.sp,
                    color = if (noticeIsError) colors.danger else colors.muted,
                )
            }
        } else {
            Surface(
                color = colors.surface,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("DeepSeek API 密钥", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = colors.text, modifier = Modifier.weight(1f))
                        Text(
                            if (savedHasKey) "已保存 " + keyHint else "尚未配置密钥",
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (savedHasKey) success else warning,
                        )
                    }
                    OutlinedTextField(
                        value = typedKey,
                        onValueChange = {
                            typedKey = it.take(512)
                            testMessage = null
                            testOk = null
                            notice = null
                            noticeIsError = false
                        },
                        singleLine = true,
                        enabled = !testing,
                        visualTransformation = if (showKey) VisualTransformation.None else PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        placeholder = {
                            Text(
                                if (savedHasKey) "已保存 " + keyHint + "（留空保持不变）" else "sk-...",
                                fontSize = 11.5.sp,
                            )
                        },
                        trailingIcon = {
                            Text(
                                if (showKey) "隐藏" else "显示",
                                fontSize = 10.5.sp,
                                color = colors.accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .clickable { showKey = !showKey }
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                            )
                        },
                        shape = RoundedCornerShape(12.dp),
                        textStyle = TextStyle(fontSize = 12.sp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (typedKey.isNotBlank()) {
                        Text("保存后使用新密钥", fontSize = 10.sp, color = colors.muted)
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        SectionButton(
                            label = "保存密钥",
                            primary = true,
                            enabled = !testing,
                        ) { saveDeepSeek() }
                        SectionButton(
                            label = if (testing) "测试中…" else "测试连接",
                            enabled = !testing,
                        ) { testDeepSeek() }
                        if (savedHasKey) {
                            SectionButton(
                                label = "清除已保存密钥",
                                danger = true,
                                enabled = !testing,
                            ) { clearDeepSeek() }
                        }
                    }
                    val tMsg = testMessage
                    if (tMsg != null) {
                        Text(
                            (if (testOk == true) "✓ " else "✗ ") + tMsg,
                            fontSize = 11.sp,
                            lineHeight = 15.sp,
                            color = if (testOk == true) success else colors.danger,
                        )
                    }
                    val nMsg = notice
                    if (nMsg != null) {
                        Text(
                            nMsg,
                            fontSize = 10.5.sp,
                            lineHeight = 14.sp,
                            color = if (noticeIsError) colors.danger else colors.muted,
                        )
                    }
                    if (!savedHasKey && typedKey.isBlank()) {
                        Text(
                            "填写 API 密钥并保存后才能用 DeepSeek 翻译。",
                            fontSize = 10.5.sp,
                            color = warning,
                        )
                    }
                    Text("接口地址（一般不用改）", fontSize = 11.sp, color = colors.muted)
                    OutlinedTextField(
                        value = baseUrl,
                        onValueChange = {
                            baseUrl = it.take(300)
                            baseDirty = true
                            testMessage = null
                            testOk = null
                            notice = null
                            noticeIsError = false
                        },
                        singleLine = true,
                        enabled = !testing,
                        placeholder = { Text(DEEPSEEK_DEFAULT_BASE_URL, fontSize = 11.sp) },
                        shape = RoundedCornerShape(12.dp),
                        textStyle = TextStyle(fontSize = 12.sp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text("模型（一般不用改）", fontSize = 11.sp, color = colors.muted)
                    OutlinedTextField(
                        value = model,
                        onValueChange = {
                            model = it.take(80)
                            modelDirty = true
                            testMessage = null
                            testOk = null
                            notice = null
                            noticeIsError = false
                        },
                        singleLine = true,
                        enabled = !testing,
                        placeholder = { Text(DEEPSEEK_DEFAULT_MODEL, fontSize = 11.sp) },
                        shape = RoundedCornerShape(12.dp),
                        textStyle = TextStyle(fontSize = 12.sp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        "密钥只保存在电脑的数据目录，不会下发给手机；手机只显示是否已保存和末 4 位。测试连接只发一条固定探针，不发送聊天内容。",
                        fontSize = 10.sp,
                        lineHeight = 14.sp,
                        color = colors.muted,
                    )
                }
            }
        }
    }
}

@Composable
private fun ProviderOptionCard(
    title: String,
    desc: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val colors = WhaleColors.current
    Surface(
        color = if (selected) colors.accent else colors.surface2,
        shape = RoundedCornerShape(12.dp),
        modifier = modifier.clip(RoundedCornerShape(12.dp)).clickable { onClick() },
    ) {
        Column(Modifier.padding(horizontal = 10.dp, vertical = 9.dp)) {
            Text(
                title,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = if (selected) Color.White else colors.text,
            )
            Spacer(Modifier.height(3.dp))
            Text(
                desc,
                fontSize = 10.sp,
                lineHeight = 14.sp,
                color = if (selected) Color.White.copy(alpha = 0.86f) else colors.muted,
            )
        }
    }
}

@Composable
private fun SectionButton(
    label: String,
    primary: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = WhaleColors.current
    val background = when {
        !enabled -> colors.surface2
        primary -> colors.accent
        danger -> colors.danger.copy(alpha = 0.14f)
        else -> colors.surface2
    }
    val foreground = when {
        !enabled -> colors.muted.copy(alpha = 0.65f)
        primary -> Color.White
        danger -> colors.danger
        else -> colors.text
    }
    Surface(
        color = background,
        shape = RoundedCornerShape(10.dp),
        modifier = Modifier.clip(RoundedCornerShape(10.dp)).clickable(enabled = enabled) { onClick() },
    ) {
        Text(
            label,
            fontSize = 11.5.sp,
            fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Normal,
            color = foreground,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
        )
    }
}
