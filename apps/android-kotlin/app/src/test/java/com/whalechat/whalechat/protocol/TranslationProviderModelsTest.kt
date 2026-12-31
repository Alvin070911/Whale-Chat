package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TranslationProviderModelsTest {
    private fun obj(json: String): JsonObject = Json.parseToJsonElement(json).jsonObject

    @Test
    fun defaultsToDshWhenPrefsMissingOrEmpty() {
        for (prefs in listOf(null, JsonObject(emptyMap()), obj("{}"))) {
            val state = parseTranslationProviderState(prefs)
            assertEquals("dsh", state.provider)
            assertFalse(state.isDeepSeek)
            assertFalse(state.deepseek.hasKey)
            assertEquals("", state.deepseek.keyHint)
            assertEquals("https://api.deepseek.com", state.deepseek.baseUrl)
            assertEquals("deepseek-chat", state.deepseek.model)
            assertEquals("尚未配置密钥", state.savedKeyStatus())
        }
    }

    @Test
    fun parsesDeepSeekPrefsAndKeyHint() {
        val state = parseTranslationProviderState(
            obj(
                """
                {
                  "translationProvider": "deepseek",
                  "translationDeepseek": {
                    "hasKey": true, "keyHint": "••••7890",
                    "baseUrl": "http://127.0.0.1:49999/", "model": "deepseek-chat"
                  },
                  "fontSize": 14
                }
                """.trimIndent(),
            ),
        )
        assertEquals("deepseek", state.provider)
        assertTrue(state.isDeepSeek)
        assertTrue(state.deepseek.hasKey)
        assertEquals("••••7890", state.deepseek.keyHint)
        assertEquals("http://127.0.0.1:49999", state.deepseek.baseUrl)
        assertEquals("deepseek-chat", state.deepseek.model)
        assertEquals("已保存密钥 ••••7890", state.savedKeyStatus())
    }

    @Test
    fun invalidOrEmptyValuesFallBackSafely() {
        // 非法来源回退 dsh
        for (provider in listOf("openai", "DEEPSEEK", "", "  ")) {
            val state = parseTranslationProviderState(obj("{\"translationProvider\":\"" + provider + "\"}"))
            assertEquals("dsh", state.provider)
        }
        val state = parseTranslationProviderState(
            obj(
                """
                {
                  "translationProvider": 123,
                  "translationDeepseek": {
                    "hasKey": false, "keyHint": "••••1234",
                    "baseUrl": "ftp://example.com", "model": "bad model!"
                  }
                }
                """.trimIndent(),
            ),
        )
        assertEquals("dsh", state.provider)
        assertFalse(state.deepseek.hasKey)
        // 没密钥时不展示残留 keyHint
        assertEquals("", state.deepseek.keyHint)
        assertEquals("https://api.deepseek.com", state.deepseek.baseUrl)
        assertEquals("deepseek-chat", state.deepseek.model)
        assertEquals("尚未配置密钥", state.savedKeyStatus())
        // translationDeepseek 不是对象也不能炸
        val weird = parseTranslationProviderState(obj("{\"translationDeepseek\":\"oops\"}"))
        assertEquals("https://api.deepseek.com", weird.deepseek.baseUrl)
        // 已保存但没给提示：仍显示已保存
        val noHint = parseTranslationProviderState(obj("{\"translationDeepseek\":{\"hasKey\":true}}"))
        assertEquals("已保存密钥", noHint.savedKeyStatus())
    }

    @Test
    fun normalizesDeepSeekBaseUrl() {
        assertEquals("https://api.deepseek.com", normalizeDeepseekBaseUrl(null))
        assertEquals("https://api.deepseek.com", normalizeDeepseekBaseUrl("  "))
        assertEquals("https://api.deepseek.com", normalizeDeepseekBaseUrl("https://api.deepseek.com/"))
        assertEquals("https://api.deepseek.com/v1", normalizeDeepseekBaseUrl("https://api.deepseek.com/v1///"))
        assertEquals("http://127.0.0.1:49999", normalizeDeepseekBaseUrl("http://127.0.0.1:49999/chat/completions"))
        assertEquals("http://127.0.0.1:49999/v1", normalizeDeepseekBaseUrl("http://127.0.0.1:49999/v1/chat/completions"))
        // 非法地址回默认
        assertEquals("https://api.deepseek.com", normalizeDeepseekBaseUrl("ftp://example.com"))
        assertEquals("https://api.deepseek.com", normalizeDeepseekBaseUrl("not a url"))
    }

    @Test
    fun validatesBaseUrlAndModel() {
        assertNull(validateDeepseekBaseUrl(null))
        assertNull(validateDeepseekBaseUrl(""))
        assertNull(validateDeepseekBaseUrl("   "))
        assertNull(validateDeepseekBaseUrl("http://127.0.0.1:49999"))
        assertNull(validateDeepseekBaseUrl("https://api.deepseek.com/v1"))
        assertTrue(validateDeepseekBaseUrl("ftp://example.com")!!.contains("http:// 或 https://"))
        assertTrue(validateDeepseekBaseUrl("not a url")!!.contains("不是有效"))
        assertTrue(validateDeepseekBaseUrl("http:///path")!!.contains("缺少主机名"))
        assertEquals("deepseek-chat", normalizeDeepseekModel(null))
        assertEquals("deepseek-chat", normalizeDeepseekModel(""))
        assertEquals("deepseek-chat", normalizeDeepseekModel("bad model!"))
        assertEquals("deepseek-chat", normalizeDeepseekModel("x".repeat(81)))
        assertEquals("deepseek-reasoner", normalizeDeepseekModel(" deepseek-reasoner "))
        assertEquals("my-model_v1.2:beta/x", normalizeDeepseekModel("my-model_v1.2:beta/x"))
    }

    @Test
    fun validatesKeyInputForSaveAndTest() {
        assertEquals("请先填写 DeepSeek API 密钥", validateDeepSeekInput("", false, ""))
        assertEquals("请先填写 DeepSeek API 密钥", validateDeepSeekInput("   ", false, "https://api.deepseek.com"))
        assertNull(validateDeepSeekInput("sk-test", false, ""))
        // 已保存密钥：留空输入也可保存/测试
        assertNull(validateDeepSeekInput("", true, ""))
        assertNull(validateDeepSeekInput(null, true, "http://127.0.0.1:49999"))
        // 新密钥太长
        assertTrue(validateDeepSeekInput("x".repeat(DEEPSEEK_KEY_MAX + 1), true, "")!!.contains("太长"))
        // 地址非法优先报地址错误
        assertTrue(validateDeepSeekInput("sk-test", false, "ftp://x")!!.contains("http:// 或 https://"))
    }

    @Test
    fun buildsProviderPatch() {
        val deepseek = translationProviderPatch("deepseek")
        assertEquals(setOf("translationProvider"), deepseek.keys)
        assertEquals("deepseek", deepseek["translationProvider"]?.jsonPrimitive?.content)
        val fallback = translationProviderPatch("openai")
        assertEquals("dsh", fallback["translationProvider"]?.jsonPrimitive?.content)
        val dsh = translationProviderPatch("dsh")
        assertEquals("dsh", dsh["translationProvider"]?.jsonPrimitive?.content)
    }

    @Test
    fun buildsSaveAndSelectPayloadWithKeyAndConfig() {
        val payload = deepseekSaveAndSelectPatch(" sk-abc ", "http://127.0.0.1:49999/", "deepseek-reasoner")
        assertEquals("deepseek", payload["translationProvider"]?.jsonPrimitive?.content)
        val ds = payload["translationDeepseek"]!!.jsonObject
        assertEquals("sk-abc", ds["apiKey"]?.jsonPrimitive?.content)
        assertEquals("http://127.0.0.1:49999", ds["baseUrl"]?.jsonPrimitive?.content)
        assertEquals("deepseek-reasoner", ds["model"]?.jsonPrimitive?.content)
        // 留空密钥 = 保留旧密钥（不带 apiKey）；地址/模型空回默认
        val keep = deepseekSaveAndSelectPatch(null, "  ", "")
        assertEquals("deepseek", keep["translationProvider"]?.jsonPrimitive?.content)
        val keepDs = keep["translationDeepseek"]!!.jsonObject
        assertEquals(setOf("baseUrl", "model"), keepDs.keys)
        assertEquals("https://api.deepseek.com", keepDs["baseUrl"]?.jsonPrimitive?.content)
        assertEquals("deepseek-chat", keepDs["model"]?.jsonPrimitive?.content)
        // 纯空白的 apiKey 也不发
        val blankKey = deepseekSaveAndSelectPatch("   ", null, null)
        assertNull(blankKey["translationDeepseek"]!!.jsonObject["apiKey"])
    }

    @Test
    fun buildsClearPayloads() {
        val clear = clearDeepseekKeyPatch()
        assertEquals("dsh", clear["translationProvider"]?.jsonPrimitive?.content)
        val ds = clear["translationDeepseek"]!!.jsonObject
        assertEquals(true, ds["clearKey"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(setOf("clearKey"), ds.keys)
        // 只清密钥不切来源
        val clearOnly = clearDeepseekKeyPatch(switchToDsh = false)
        assertNull(clearOnly["translationProvider"])
        assertEquals(true, clearOnly["translationDeepseek"]!!.jsonObject["clearKey"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun buildsTestRequestOmittingBlankFields() {
        assertTrue(buildDeepSeekTestRequest().isEmpty())
        assertTrue(buildDeepSeekTestRequest("  ", "", null).isEmpty())
        val full = buildDeepSeekTestRequest(" sk-new ", " http://127.0.0.1:49999 ", " deepseek-chat ")
        assertEquals("sk-new", full["apiKey"]?.jsonPrimitive?.content)
        assertEquals("http://127.0.0.1:49999", full["baseUrl"]?.jsonPrimitive?.content)
        assertEquals("deepseek-chat", full["model"]?.jsonPrimitive?.content)
        val savedKeyOnly = buildDeepSeekTestRequest(null, "http://127.0.0.1:49999", null)
        assertEquals(setOf("baseUrl"), savedKeyOnly.keys)
        assertEquals("http://127.0.0.1:49999", savedKeyOnly["baseUrl"]?.jsonPrimitive?.content)
    }

    @Test
    fun parsesTestResponseSuccessAndErrors() {
        val ok = parseDeepSeekTestResponse(200, obj("{\"ok\":true,\"model\":\"deepseek-chat\",\"latencyMs\":321}"))
        assertTrue(ok is DeepSeekTestOutcome.Success)
        val result = (ok as DeepSeekTestOutcome.Success).result
        assertEquals("deepseek-chat", result.model)
        assertEquals(321L, result.latencyMs)
        assertEquals("连接成功 · 模型 deepseek-chat · 321 ms", deepSeekTestSuccessText(result))
        // 小数延迟四舍五入；缺失字段兜底
        val rounded = parseDeepSeekTestResponse(200, obj("{\"ok\":true,\"latencyMs\":12.6}")) as DeepSeekTestOutcome.Success
        assertEquals("deepseek-chat", rounded.result.model)
        assertEquals(13L, rounded.result.latencyMs)
        val bare = parseDeepSeekTestResponse(200, null) as DeepSeekTestOutcome.Success
        assertEquals(0L, bare.result.latencyMs)
        // 400 / 503 带 host 文案：原样展示
        val badKey = parseDeepSeekTestResponse(400, obj("{\"error\":\"DeepSeek API 密钥无效（401）：Invalid API key\"}"))
        assertTrue(badKey is DeepSeekTestOutcome.Failure)
        assertEquals("DeepSeek API 密钥无效（401）：Invalid API key", (badKey as DeepSeekTestOutcome.Failure).error)
        val offline = parseDeepSeekTestResponse(503, obj("{\"error\":\"无法连接 DeepSeek：ECONNREFUSED\"}"))
        assertEquals("无法连接 DeepSeek：ECONNREFUSED", (offline as DeepSeekTestOutcome.Failure).error)
        // 200 但 ok:false / error 也按失败处理
        val softFail = parseDeepSeekTestResponse(200, obj("{\"ok\":false,\"error\":\"DeepSeek 服务暂时不可用（500）\"}"))
        assertEquals("DeepSeek 服务暂时不可用（500）", (softFail as DeepSeekTestOutcome.Failure).error)
        assertEquals("测试连接失败", (parseDeepSeekTestResponse(200, obj("{\"ok\":false}")) as DeepSeekTestOutcome.Failure).error)
    }

    @Test
    fun parsesTestResponseWithoutErrorBody() {
        assertEquals("测试请求参数有误（400）", (parseDeepSeekTestResponse(400, null) as DeepSeekTestOutcome.Failure).error)
        assertEquals("主机不支持测试连接（404）", (parseDeepSeekTestResponse(404, obj("{}")) as DeepSeekTestOutcome.Failure).error)
        assertEquals("DeepSeek 暂时不可用（503）", (parseDeepSeekTestResponse(503, obj("{}")) as DeepSeekTestOutcome.Failure).error)
        assertEquals("测试连接失败（500）", (parseDeepSeekTestResponse(500, null) as DeepSeekTestOutcome.Failure).error)
        // 非 JSON 响应（body=null）的 200 也安全
        assertTrue(parseDeepSeekTestResponse(200, null) is DeepSeekTestOutcome.Success)
    }

    @Test
    fun keyHintNeverExposesLongStrings() {
        assertEquals("", normalizeDeepseekKeyHint(null))
        assertEquals("", normalizeDeepseekKeyHint("  "))
        assertEquals("••••7890", normalizeDeepseekKeyHint("••••7890"))
        val long = normalizeDeepseekKeyHint("sk-1234567890abcdef7890")
        assertTrue(long.endsWith("7890"))
        assertTrue(long.length < 20)
        assertFalse(long.contains("1234567890"))
    }
}
