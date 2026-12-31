package com.whalechat.whalechat.protocol

import java.net.URI
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

/**
 * v1.4 翻译来源设置（插件桥接 DSH / DeepSeek API 密钥直连）：
 * 纯解析、校验与 space `prefs.set` / `POST /translate/test` payload 生成，方便单测。
 * 与 host（translation-deepseek.ts / host.ts prefsJson / savePrefs）保持同一套规则。
 */
const val TRANSLATION_PROVIDER_DSH = "dsh"
const val TRANSLATION_PROVIDER_DEEPSEEK = "deepseek"
const val DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com"
const val DEEPSEEK_DEFAULT_MODEL = "deepseek-chat"
const val DEEPSEEK_KEY_MAX = 512
private val DEEPSEEK_MODEL_RE = Regex("^[A-Za-z0-9._:/-]{1,80}$")

/** 非法/空一律回退 dsh（与 host 的 translationProvider 归一化一致）。 */
fun normalizeTranslationProvider(raw: String?): String =
    if (raw?.trim() == TRANSLATION_PROVIDER_DEEPSEEK) TRANSLATION_PROVIDER_DEEPSEEK else TRANSLATION_PROVIDER_DSH

/** 用户显式填写的接口地址是否合法；空（使用默认/已保存）返回 null。 */
fun validateDeepseekBaseUrl(raw: String?): String? {
    val value = raw?.trim() ?: ""
    if (value.isEmpty()) return null
    val uri = runCatching { URI(value) }.getOrNull() ?: return "接口地址不是有效的网址"
    val scheme = uri.scheme?.lowercase() ?: return "接口地址不是有效的网址"
    if (scheme != "http" && scheme != "https") return "接口地址需要以 http:// 或 https:// 开头"
    if (uri.host.isNullOrBlank()) return "接口地址缺少主机名"
    return null
}

/** 归一化成不带尾斜杠、不带 /chat/completions 的 base；空/非法回默认官方地址（与 host 一致）。 */
fun normalizeDeepseekBaseUrl(raw: String?): String {
    val value = raw?.trim() ?: ""
    if (value.isEmpty()) return DEEPSEEK_DEFAULT_BASE_URL
    if (validateDeepseekBaseUrl(value) != null) return DEEPSEEK_DEFAULT_BASE_URL
    val uri = runCatching { URI(value) }.getOrNull() ?: return DEEPSEEK_DEFAULT_BASE_URL
    val scheme = uri.scheme?.lowercase() ?: return DEEPSEEK_DEFAULT_BASE_URL
    val host = uri.host?.takeIf { it.isNotBlank() } ?: return DEEPSEEK_DEFAULT_BASE_URL
    val portPart = if (uri.port >= 0) ":" + uri.port else ""
    var pathname = (uri.rawPath ?: "").replace(Regex("/+$"), "")
    if (pathname.lowercase().endsWith("/chat/completions")) {
        pathname = pathname.dropLast("/chat/completions".length).replace(Regex("/+$"), "")
    }
    return (scheme + "://" + host + portPart + pathname).replace(Regex("/+$"), "")
}

/** 模型名：只允许字母数字和 . _ : / -，最长 80；非法/空回默认 deepseek-chat。 */
fun normalizeDeepseekModel(raw: String?): String {
    val value = raw?.trim() ?: ""
    return if (value.isNotEmpty() && DEEPSEEK_MODEL_RE.matches(value)) value else DEEPSEEK_DEFAULT_MODEL
}

/** 密钥提示：只露末 4 位（host 已脱敏，这里再做长度兜底，避免任何长串被展示）。 */
fun normalizeDeepseekKeyHint(raw: String?): String {
    val value = raw?.trim() ?: ""
    if (value.isEmpty()) return ""
    return if (value.length <= 20) value else value.take(8) + "…" + value.takeLast(4)
}

/** 主机 prefs 里的只读脱敏视图 translationDeepseek。 */
data class DeepSeekConfig(
    val hasKey: Boolean = false,
    val keyHint: String = "",
    val baseUrl: String = DEEPSEEK_DEFAULT_BASE_URL,
    val model: String = DEEPSEEK_DEFAULT_MODEL,
)

data class TranslationProviderState(
    val provider: String = TRANSLATION_PROVIDER_DSH,
    val deepseek: DeepSeekConfig = DeepSeekConfig(),
) {
    val isDeepSeek: Boolean get() = provider == TRANSLATION_PROVIDER_DEEPSEEK

    /** 设置页「已保存密钥 ••••7890 / 尚未配置密钥」状态文案。 */
    fun savedKeyStatus(): String = when {
        !deepseek.hasKey -> "尚未配置密钥"
        deepseek.keyHint.isNotBlank() -> "已保存密钥 " + deepseek.keyHint
        else -> "已保存密钥"
    }
}

/** 从 host prefs JSON（prefs.get / prefs.set / prefs.state 的 payload.prefs）宽容解析。 */
fun parseTranslationProviderState(prefs: JsonObject?): TranslationProviderState {
    val raw = prefs?.get("translationDeepseek") as? JsonObject
    val hasKey = raw?.str("hasKey")?.toBooleanStrictOrNull() == true
    return TranslationProviderState(
        provider = normalizeTranslationProvider(prefs?.str("translationProvider")),
        deepseek = DeepSeekConfig(
            hasKey = hasKey,
            // 没有密钥时不展示任何残留提示
            keyHint = if (hasKey) normalizeDeepseekKeyHint(raw?.str("keyHint")) else "",
            baseUrl = normalizeDeepseekBaseUrl(raw?.str("baseUrl")),
            model = normalizeDeepseekModel(raw?.str("model")),
        ),
    )
}

private fun JsonObject?.str(key: String): String? = (this?.get(key) as? JsonPrimitive)?.contentOrNull

/** 只切来源：space prefs.set `{translationProvider:'deepseek'|'dsh'}`。 */
fun translationProviderPatch(provider: String): JsonObject = buildJsonObject {
    put("translationProvider", JsonPrimitive(normalizeTranslationProvider(provider)))
}

/** 保存 DeepSeek 密钥 + 地址/模型并切到 DeepSeek（「保存密钥」按钮）；apiKey 留空不发（保留旧密钥）。 */
fun deepseekSaveAndSelectPatch(apiKey: String? = null, baseUrl: String? = null, model: String? = null): JsonObject =
    buildJsonObject {
        put("translationProvider", JsonPrimitive(TRANSLATION_PROVIDER_DEEPSEEK))
        put("translationDeepseek", buildDeepseekConfigJson(apiKey, baseUrl, model))
    }

/** 只保存 DeepSeek 地址/模型（不切来源、不动密钥）。 */
fun deepseekConfigPatch(baseUrl: String? = null, model: String? = null): JsonObject = buildJsonObject {
    put("translationDeepseek", buildDeepseekConfigJson(null, baseUrl, model))
}

private fun buildDeepseekConfigJson(apiKey: String?, baseUrl: String?, model: String?): JsonObject = buildJsonObject {
    val cleanKey = apiKey?.trim() ?: ""
    if (cleanKey.isNotEmpty()) put("apiKey", JsonPrimitive(cleanKey))
    put("baseUrl", JsonPrimitive(normalizeDeepseekBaseUrl(baseUrl)))
    put("model", JsonPrimitive(normalizeDeepseekModel(model)))
}

/** 清除已保存密钥；switchToDsh=true 时一并切回插件桥接，避免 DeepSeek 无密钥时翻译不可用。 */
fun clearDeepseekKeyPatch(switchToDsh: Boolean = true): JsonObject = buildJsonObject {
    if (switchToDsh) put("translationProvider", JsonPrimitive(TRANSLATION_PROVIDER_DSH))
    put("translationDeepseek", buildJsonObject { put("clearKey", JsonPrimitive(true)) })
}

/** 「保存密钥 / 测试连接」前校验：返回错误文案；null = 可继续。 */
fun validateDeepSeekInput(typedKey: String?, savedHasKey: Boolean, baseUrl: String?): String? {
    val key = typedKey?.trim() ?: ""
    if (key.isEmpty() && !savedHasKey) return "请先填写 DeepSeek API 密钥"
    if (key.length > DEEPSEEK_KEY_MAX) return "DeepSeek API 密钥太长"
    return validateDeepseekBaseUrl(baseUrl)
}

/** POST /translate/test 请求体：apiKey / baseUrl / model 都可选；留空交给主机用已保存值。 */
fun buildDeepSeekTestRequest(
    apiKey: String? = null,
    baseUrl: String? = null,
    model: String? = null,
): JsonObject = buildJsonObject {
    val key = apiKey?.trim() ?: ""
    if (key.isNotEmpty()) put("apiKey", JsonPrimitive(key))
    val base = baseUrl?.trim() ?: ""
    if (base.isNotEmpty()) put("baseUrl", JsonPrimitive(base))
    val m = model?.trim() ?: ""
    if (m.isNotEmpty()) put("model", JsonPrimitive(m))
}

data class DeepSeekTestResult(val model: String, val latencyMs: Long)

sealed class DeepSeekTestOutcome {
    data class Success(val result: DeepSeekTestResult) : DeepSeekTestOutcome()
    data class Failure(val error: String) : DeepSeekTestOutcome()
}

/** 解析 POST /translate/test：200 `{ok:true,model,latencyMs}`；错误 400/503 `{error}`（也容忍 200+error/ok:false）。 */
fun parseDeepSeekTestResponse(statusCode: Int, body: JsonObject?): DeepSeekTestOutcome {
    val error = body?.str("error")?.trim()?.takeIf { it.isNotEmpty() }
    if (error != null) return DeepSeekTestOutcome.Failure(error)
    if (statusCode !in 200..299) {
        return DeepSeekTestOutcome.Failure(
            when (statusCode) {
                400 -> "测试请求参数有误（400）"
                404 -> "主机不支持测试连接（404）"
                503 -> "DeepSeek 暂时不可用（503）"
                else -> "测试连接失败（" + statusCode + "）"
            },
        )
    }
    if (body?.str("ok") == "false") return DeepSeekTestOutcome.Failure("测试连接失败")
    val model = body?.str("model")?.trim()?.takeIf { it.isNotEmpty() } ?: DEEPSEEK_DEFAULT_MODEL
    val latency = body?.str("latencyMs")?.trim()?.toDoubleOrNull()?.let { Math.max(0L, Math.round(it)) } ?: 0L
    return DeepSeekTestOutcome.Success(DeepSeekTestResult(model = model, latencyMs = latency))
}

/** 测试成功文案（与桌面端一致）：连接成功 · 模型 xxx · N ms。 */
fun deepSeekTestSuccessText(result: DeepSeekTestResult): String =
    "连接成功 · 模型 " + result.model + " · " + result.latencyMs + " ms"
