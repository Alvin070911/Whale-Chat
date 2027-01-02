package com.whalechat.whalechat.net

import android.content.Context
import coil.Coil
import coil.ImageLoader
import com.whalechat.whalechat.data.AppPrefs
import com.whalechat.whalechat.data.MessageStore
import com.whalechat.whalechat.protocol.Base64
import com.whalechat.whalechat.protocol.CalendarItem
import com.whalechat.whalechat.protocol.CalendarOpResult
import com.whalechat.whalechat.protocol.CalendarRange
import com.whalechat.whalechat.protocol.CalendarState
import com.whalechat.whalechat.protocol.ChatMessage
import com.whalechat.whalechat.protocol.ConversationInfo
import com.whalechat.whalechat.protocol.ConversationDraft
import com.whalechat.whalechat.protocol.Crypto
import com.whalechat.whalechat.protocol.DeepSeekStatusInfo
import com.whalechat.whalechat.protocol.DeepSeekTestOutcome
import com.whalechat.whalechat.protocol.buildDeepSeekTestRequest
import com.whalechat.whalechat.protocol.parseDeepSeekTestResponse
import com.whalechat.whalechat.protocol.Frame
import com.whalechat.whalechat.protocol.PairingPayload
import com.whalechat.whalechat.protocol.PersonaQuizAnswer
import com.whalechat.whalechat.protocol.PersonaQuizMeta
import com.whalechat.whalechat.protocol.PersonaQuizResult
import com.whalechat.whalechat.protocol.ProtocolException
import com.whalechat.whalechat.protocol.SecureChannel
import com.whalechat.whalechat.protocol.TranslationInfo
import com.whalechat.whalechat.protocol.Wire
import com.whalechat.whalechat.protocol.applyTranslationUpdate
import com.whalechat.whalechat.protocol.autoTranslatePatch
import com.whalechat.whalechat.protocol.buildPersonaQuizRequest
import com.whalechat.whalechat.protocol.calBool
import com.whalechat.whalechat.protocol.calString
import com.whalechat.whalechat.protocol.changedConversationLanguages
import com.whalechat.whalechat.protocol.effectiveLanguage
import com.whalechat.whalechat.protocol.mergeFetchedTranslations
import com.whalechat.whalechat.protocol.parseTranslationFrame
import com.whalechat.whalechat.protocol.parseDeepSeekStatus
import com.whalechat.whalechat.protocol.parseTranslationRecord
import com.whalechat.whalechat.protocol.parseTranslationsPayload
import com.whalechat.whalechat.protocol.removeTranslations
import com.whalechat.whalechat.protocol.removeTranslationsForChat
import com.whalechat.whalechat.protocol.textMayContainLink
import com.whalechat.whalechat.protocol.translationTarget
import com.whalechat.whalechat.ui.deco.DecoParser
import com.whalechat.whalechat.ui.deco.DecoSelection
import com.whalechat.whalechat.ui.deco.DecoState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.net.URLEncoder
import javax.net.ssl.SSLContext
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

enum class ClientStatus { Idle, Connecting, Pairing, Connected, Error }

/** 手机端连接：配对、加密收发、断线重连、媒体上传下载。 */
class WhaleClient(val context: Context, val prefs: AppPrefs, val store: MessageStore) {
    private val rootJob = SupervisorJob()
    private val scope = CoroutineScope(rootJob + Dispatchers.IO)
    private val disposed = AtomicBoolean(false)
    private var http = createHttpClient(prefs.tlsCertSha256Fingerprint)
    private var imageLoader = installImageLoader(http)

    private var socket: WebSocket? = null
    private var channel: SecureChannel? = null
    private var master: ByteArray? = null
    private var pendingPairToken: String? = null
    private var pendingClientNonce: ByteArray? = null
    private var reconnectJob: Job? = null
    private var retry = 0
    private var closing = false
    private var maxSeq = store.maxSeq()
    private var syncTargetCursor = 0L
    private var syncPageCursor = 0L
    private var deletionSnapshotAckSent = true
    private var fullHistoryPagesComplete = false
    private var fullSyncCompletionSent = false
    private val deletionSnapshotAccumulator = DeletionSnapshotAccumulator()
    private var pendingFullSyncReset = false
    private var fullSyncInProgress = false
    private var fullSyncPreserveLocalHistory = false
    private var syncTargetGeneration: String? = null
    private var pendingWelcomeServices = false

    private fun createHttpClient(fingerprint: String?): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .pingInterval(20, TimeUnit.SECONDS)
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
        if (HostCertificatePinning.isValidFingerprint(fingerprint)) {
            val pin = fingerprint!!
            val trustManager = HostCertificatePinning.trustManager(pin)
            val sslContext = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf(trustManager), SecureRandom())
            }
            builder.sslSocketFactory(sslContext.socketFactory, trustManager)
            // The QR-pinned certificate is the host identity; LAN IP changes do not rotate it.
            // This verifier independently rechecks validity and the exact DER fingerprint.
            builder.hostnameVerifier(HostCertificatePinning.hostnameVerifier(pin, prefs.host))
        }
        return builder.build()
    }

    private fun installImageLoader(client: OkHttpClient): ImageLoader {
        val loader = ImageLoader.Builder(context.applicationContext)
            .okHttpClient(client)
            .build()
        // Every Coil AsyncImage/rememberAsyncImagePainter request must share the same
        // TLS pinning policy as media downloads and WSS/HTTPS API calls.
        Coil.setImageLoader(loader)
        return loader
    }

    private fun replaceHttpClientForPin(fingerprint: String?) {
        val previousHttp = http
        val previousImageLoader = imageLoader
        val nextHttp = createHttpClient(fingerprint)
        val nextImageLoader = installImageLoader(nextHttp)
        http = nextHttp
        imageLoader = nextImageLoader
        previousImageLoader.shutdown()
        previousHttp.dispatcher.cancelAll()
        previousHttp.connectionPool.evictAll()
        previousHttp.dispatcher.executorService.shutdown()
    }

    private fun urlHost(): String {
        val raw = prefs.host.trim().removePrefix("[").removeSuffix("]")
        val normalized = raw.replace("%", "%25")
        return if (normalized.contains(":")) "[$normalized]" else normalized
    }

    private fun mediaBaseUrl(): String = "https://" + urlHost() + ":" + prefs.mediaPort

    private val _messages = MutableStateFlow<List<ChatMessage>>(emptyList())
    val messages: StateFlow<List<ChatMessage>> = _messages

    private val _conversations = MutableStateFlow<List<ConversationInfo>>(emptyList())
    val conversations: StateFlow<List<ConversationInfo>> = _conversations

    // ---------------- 对话翻译（v1.4） ----------------

    private val _translations = MutableStateFlow<Map<String, TranslationInfo>>(emptyMap())
    /** 译文：messageId → 当前译文 / 状态（ready / pending / error）；来源 GET /translations 与 WS translation 帧。 */
    val translations: StateFlow<Map<String, TranslationInfo>> = _translations

    /** 翻译提示（手动翻译失败 / 无需翻译等）→ 由界面弹 Toast。 */
    var onTranslateToast: ((String) -> Unit)? = null

    /** 主机最近一次推送的会话列表（只用于识别语言变化；本机编辑会先乐观更新 _conversations）。 */
    private var hostConversations: List<ConversationInfo> = emptyList()

    private val _status = MutableStateFlow(ClientStatus.Idle)
    val status: StateFlow<ClientStatus> = _status

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error

    // ---------------- DeepSeek 服务状态（v2.1.0，经主机 WS 帧同步） ----------------

    private val _deepSeekStatus = MutableStateFlow(DeepSeekStatusInfo())
    /** 官方服务状态：主机推送的 deepseek-status 帧；没收到前界面显示“状态检查中…”，不伪装正常。 */
    val deepSeekStatus: StateFlow<DeepSeekStatusInfo> = _deepSeekStatus

    private var secretMigrationReady = true

    init {
        try {
            prefs.migrateLegacySecrets()
        } catch (error: Exception) {
            secretMigrationReady = false
            _error.value = "本机密钥迁移失败，已停止连接以保护配对身份：" + (error.message ?: "存储错误")
            _status.value = ClientStatus.Error
        }
    }

    private val _hostTyping = MutableStateFlow(false)
    val hostTyping: StateFlow<Boolean> = _hostTyping

    private val _hostName = MutableStateFlow(prefs.host.ifEmpty { "这台电脑" })
    val hostName: StateFlow<String> = _hostName

    var activeChatId: String = "chat"
        private set

    /** 收到别人发的消息时回调（通知用）。 */
    var onIncoming: ((ChatMessage) -> Unit)? = null

    /** 收到通话信令时回调。 */
    var onCall: ((Frame) -> Unit)? = null  // 通话功能已移除，保留字段避免大改

    private val _space = MutableStateFlow<Frame?>(null)
    /** 空间的最近一次回包（op + payload）。 */
    val space: StateFlow<Frame?> = _space

    private val _deco = MutableStateFlow<DecoState?>(null)
    /** 装扮：自己一份、电脑一份（规范第 4 章）。 */
    val deco: StateFlow<DecoState?> = _deco

    private val _decoCatalog = MutableStateFlow<JsonObject?>(null)
    val decoCatalog: StateFlow<JsonObject?> = _decoCatalog

    // ---------------- 日历 / 任务 / 提醒 ----------------

    private val _calendar = MutableStateFlow<CalendarState?>(null)
    /** 日历快照：当前范围条目 + 无日期待办 + 只读日记。先读本地缓存，再等主机 calendar.state。 */
    val calendar: StateFlow<CalendarState?> = _calendar

    private val _calendarRange = MutableStateFlow<CalendarRange?>(null)
    /** 当前日历请求/缓存的日期范围。 */
    val calendarRange: StateFlow<CalendarRange?> = _calendarRange

    private val _calendarLoading = MutableStateFlow(false)
    /** 正在向主机拉取当前范围的日历。 */
    val calendarLoading: StateFlow<Boolean> = _calendarLoading

    private val _calendarBusy = MutableStateFlow(false)
    /** 写操作进行中（防重复提交）。 */
    val calendarBusy: StateFlow<Boolean> = _calendarBusy

    private val _calendarOpResult = MutableStateFlow<CalendarOpResult?>(null)
    /** 最近一次写操作结果：弹窗据此关闭或显示错误。 */
    val calendarOpResult: StateFlow<CalendarOpResult?> = _calendarOpResult

    /** 日历提示（连不上电脑 / 主机返回错误）→ 由界面弹 Toast。 */
    var onCalendarToast: ((String) -> Unit)? = null

    @Volatile private var calendarRequested: CalendarRange? = null
    @Volatile private var calendarAwaitingSave = false
    @Volatile private var calendarAwaitingOp = false
    private val calendarOpSeq = java.util.concurrent.atomic.AtomicLong(0)
    private var calendarOpTimeout: Job? = null
    private var calendarRefreshJob: Job? = null

    /** 默认范围：今天 -35 天 .. 今天 +35 天。 */
    fun defaultCalendarRange(): CalendarRange {
        val today = com.whalechat.whalechat.ui.todayStr()
        return CalendarRange(
            from = com.whalechat.whalechat.ui.addDaysStr(today, -35),
            to = com.whalechat.whalechat.ui.addDaysStr(today, 35),
        )
    }

    /** 启动时先读本地缓存，离线也能看上次同步到的日历。 */
    private fun loadCalendarCache() {
        val cached = runCatching {
            prefs.calendarCache?.let { CalendarState.fromJson(Wire.json.parseToJsonElement(it).jsonObject) }
        }.getOrNull() ?: return
        _calendar.value = cached
        _calendarRange.value = CalendarRange(cached.from, cached.to)
        // Android cancels this package's alarms on force-stop. Restore reminders from
        // the durable calendar snapshot on the next explicit app launch, even offline.
        runCatching { CalendarAlarms.schedule(context, cached) }
    }

    /**
     * 请求某个日期区间的日历（YYYY-MM-DD 闭区间）；范围没变且已有数据时跳过。
     * 离线时只记住范围，不发帧；重连 welcome 后会按记住的范围补拉。
     */
    fun requestCalendarRange(from: String, to: String, force: Boolean = false) {
        val range = CalendarRange(from, to)
        if (!force) {
            val current = _calendar.value
            if (current != null && current.from == from && current.to == to) return
            if (calendarRequested == range) return
        }
        calendarRequested = range
        _calendarRange.value = range
        if (!connected) {
            _calendarLoading.value = false
            return
        }
        _calendarLoading.value = true
        val sent = sendOrFalse(
            Wire.calendar(
                "get",
                buildJsonObject {
                    put("from", JsonPrimitive(from))
                    put("to", JsonPrimitive(to))
                },
            ),
        )
        if (!sent) _calendarLoading.value = false
    }

    /** 重新拉当前范围（没有范围就用默认今天前后 35 天）。 */
    fun calendarRefresh() {
        val range = _calendarRange.value ?: defaultCalendarRange()
        requestCalendarRange(range.from, range.to, force = true)
    }

    /** 收到 refresh / saved 后短延迟合并一次拉取，避免连发两次 calendar.get。 */
    private fun scheduleCalendarRefresh(delayMs: Long = 80L) {
        calendarRefreshJob?.cancel()
        calendarRefreshJob = scope.launch {
            delay(delayMs)
            calendarRefresh()
        }
    }

    /** welcome（含配对成功/断线重连）后按当前范围要一次日历。 */
    private fun onCalendarConnected() {
        val range = _calendarRange.value ?: defaultCalendarRange()
        requestCalendarRange(range.from, range.to, force = true)
    }

    /** 结束一次写操作：清 busy、取消超时、按需发结果、失败弹 toast。 */
    private fun finishCalendarOp(ok: Boolean, message: String? = null, toast: Boolean = true) {
        calendarOpTimeout?.cancel()
        calendarOpTimeout = null
        val wasAwaiting = calendarAwaitingSave || calendarAwaitingOp
        calendarAwaitingSave = false
        calendarAwaitingOp = false
        _calendarBusy.value = false
        // 只在确实有一次操作在等结果时发结果事件，避免迟到的 saved 误关下一个弹窗
        if (wasAwaiting) {
            _calendarOpResult.value = CalendarOpResult(calendarOpSeq.incrementAndGet(), ok, message)
        }
        if (!ok && toast) onCalendarToast?.invoke(message ?: "操作没成功，请稍后再试")
    }

    private fun beginCalendarOp(save: Boolean) {
        calendarOpTimeout?.cancel()
        calendarAwaitingSave = save
        calendarAwaitingOp = true
        _calendarBusy.value = true
        calendarOpTimeout = scope.launch {
            delay(10_000)
            if (calendarAwaitingSave || calendarAwaitingOp) {
                finishCalendarOp(false, "电脑没有回应，稍后再试")
                scheduleCalendarRefresh()
            }
        }
    }

    private fun ensureCalendarOnline(action: String): Boolean {
        if (connected) return true
        onCalendarToast?.invoke("连不上电脑，暂时不能" + action)
        return false
    }

    /**
     * 新建或编辑日历条目：payload 无 id = 新建（主机强制 author=mobile）；有 id = 编辑（可带 scope）。
     * 返回是否成功把帧发出去；结果通过 calendarBusy / calendarOpResult 通知界面。
     */
    fun calendarSave(payload: JsonObject): Boolean {
        if (!ensureCalendarOnline("保存")) return false
        beginCalendarOp(save = true)
        val sent = sendOrFalse(Wire.calendar("save", payload))
        if (!sent) {
            finishCalendarOp(false, "连不上电脑，暂时不能保存", toast = false)
            onCalendarToast?.invoke("连不上电脑，暂时不能保存")
        }
        return sent
    }

    /** 完成 / 取消完成：只影响这一次；乐观更新勾选状态，主机 refresh 回来后以主机为准。 */
    fun calendarComplete(id: String, done: Boolean = true): Boolean {
        if (!ensureCalendarOnline("修改")) return false
        val sent = sendOrFalse(
            Wire.calendar(
                "complete",
                buildJsonObject {
                    put("id", JsonPrimitive(id))
                    put("done", JsonPrimitive(done))
                },
            ),
        )
        if (!sent) {
            onCalendarToast?.invoke("连不上电脑，暂时不能修改")
            return false
        }
        val now = System.currentTimeMillis()
        applyCalendarItem(id) { it.copy(done = done, doneAt = if (done) now else null) }
        beginCalendarOp(save = false)
        return true
    }

    /** 稍后提醒（分钟，1–120）；Android 界面暂未放按钮，留给通知/后续使用。 */
    fun calendarSnooze(id: String, minutes: Int): Boolean {
        if (!ensureCalendarOnline("修改")) return false
        val sent = sendOrFalse(
            Wire.calendar(
                "snooze",
                buildJsonObject {
                    put("id", JsonPrimitive(id))
                    put("minutes", JsonPrimitive(minutes))
                },
            ),
        )
        if (!sent) {
            onCalendarToast?.invoke("连不上电脑，暂时不能修改")
            return false
        }
        beginCalendarOp(save = false)
        return true
    }

    /** 删除：scope=single 仅这一次 / future 从这次起；成功后主机 refresh，界面自动重拉。 */
    fun calendarDelete(id: String, scope: String = "single"): Boolean {
        if (!ensureCalendarOnline("删除")) return false
        val sent = sendOrFalse(
            Wire.calendar(
                "delete",
                buildJsonObject {
                    put("id", JsonPrimitive(id))
                    put("scope", JsonPrimitive(scope))
                },
            ),
        )
        if (!sent) {
            onCalendarToast?.invoke("连不上电脑，暂时不能删除")
            return false
        }
        beginCalendarOp(save = false)
        return true
    }

    /** 本地乐观改一条（完成勾选）：同时写回缓存，避免界面闪回旧状态。 */
    private fun applyCalendarItem(id: String, transform: (CalendarItem) -> CalendarItem) {
        val current = _calendar.value ?: return
        var changed = false
        val items = current.items.map {
            if (it.id == id) {
                changed = true
                transform(it)
            } else {
                it
            }
        }
        val undated = current.undated.map {
            if (it.id == id) {
                changed = true
                transform(it)
            } else {
                it
            }
        }
        if (!changed) return
        val next = current.copy(items = items, undated = undated)
        _calendar.value = next
        prefs.calendarCache = next.toJson().toString()
        runCatching { CalendarAlarms.schedule(context, next) }
    }

    /** 发自己的装扮选择：主机存下来并回推 state。 */
    fun sendDeco(selection: DecoSelection) {
        val payload = buildJsonObject {
            put("enable", JsonPrimitive(selection.enable))
            put("frame", JsonPrimitive(selection.frame ?: ""))
            put("bubble", JsonPrimitive(selection.bubble ?: ""))
            put("pendants", kotlinx.serialization.json.JsonArray(selection.pendants.map { JsonPrimitive(it) }))
            put("background", JsonPrimitive(selection.background ?: ""))
        }
        send(Wire.deco("set", payload))
    }

    /** 换头像：先传到主机，再把 mediaId 记到 owner 上（target = self / dsh）。 */
    fun setAvatar(target: String, bytes: ByteArray, name: String, mime: String) {
        scope.launch {
            try {
                val id = upload(bytes, name, mime)
                sendDecoAvatar(target, id)
            } catch (error: Exception) {
                _error.value = "头像上传失败：" + (error.message ?: "")
            }
        }
    }

    /** 上传一张自定义装饰（气泡/框/挂件/背景），传完通知主机登记。 */
  fun uploadCustom(kind: String, bytes: ByteArray, name: String, mime: String) {
    scope.launch {
      try {
        val id = upload(bytes, name, mime)
        send(
          Wire.deco(
            "custom",
            buildJsonObject {
              put("kind", JsonPrimitive(kind))
              put("name", JsonPrimitive(name.substringBeforeLast('.').take(24)))
              put("mediaId", JsonPrimitive(id))
            },
          ),
        )
        _error.value = ""
      } catch (error: Exception) {
        _error.value = "装饰上传失败：" + (error.message ?: "")
      }
    }
  }

  /** 表情包列表：走 47801（手机够不着 127.0.0.1 的 API）。 */
  suspend fun stickers(): List<Pair<String, String>> = withContext(Dispatchers.IO) {
    runCatching {
      val token = authHeader() ?: return@runCatching emptyList()
      val url = mediaBaseUrl() + "/stickers"
      val response = http.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute()
      val body = response.body?.string() ?: return@runCatching emptyList()
      val root = kotlinx.serialization.json.Json.parseToJsonElement(body) as JsonObject
      val arr = root["stickers"] as? kotlinx.serialization.json.JsonArray ?: return@runCatching emptyList()
      arr.mapNotNull { item ->
        val obj = item as? JsonObject ?: return@mapNotNull null
        val name = (obj["name"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: return@mapNotNull null
        val id = (obj["mediaId"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: return@mapNotNull null
        name to id
      }
    }.getOrDefault(emptyList())
  }

  /** 删掉一个自己上传的装饰。 */
  fun deleteCustomDeco(id: String) {
    scope.launch {
      runCatching {
        val token = authHeader() ?: return@runCatching
        val url = mediaBaseUrl() + "/deco-delete"
        val body = buildJsonObject { put("id", JsonPrimitive(id)) }.toString()
        http.newCall(
          Request.Builder().url(url).header("Authorization", token)
            .post(body.toRequestBody("application/json".toMediaTypeOrNull())).build(),
        ).execute()
      }
    }
  }

  /** 上传并登记一张表情包。 */
  fun uploadSticker(bytes: ByteArray, name: String, mime: String) {
    scope.launch {
      runCatching {
        val id = upload(bytes, name, mime)
        val token = authHeader() ?: return@runCatching
        val url = mediaBaseUrl() + "/sticker-add"
        val body = buildJsonObject {
          put("mediaId", JsonPrimitive(id))
          put("name", JsonPrimitive(name))
        }.toString()
        http.newCall(
          Request.Builder().url(url).header("Authorization", token)
            .post(body.toRequestBody("application/json".toMediaTypeOrNull())).build(),
        ).execute()
      }
    }
  }

  /** 删一张表情包。 */
  fun removeSticker(id: String) {
    scope.launch {
      runCatching {
        val token = authHeader() ?: return@runCatching
        val url = mediaBaseUrl() + "/sticker?id=" + id
        http.newCall(Request.Builder().url(url).header("Authorization", token).delete().build()).execute()
      }
    }
  }

  /** 发一张表情包。 */
  fun sendSticker(mediaId: String, name: String) {
    scope.launch {
      runCatching {
        val token = authHeader() ?: return@runCatching
        val url = mediaBaseUrl() + "/sticker"
        val body = buildJsonObject {
          put("mediaId", JsonPrimitive(mediaId))
          put("name", JsonPrimitive(name))
        }.toString()
        http.newCall(
          Request.Builder()
            .url(url)
            .header("Authorization", token)
            .post(body.toRequestBody("application/json".toMediaTypeOrNull()))
            .build(),
        ).execute()
      }
    }
  }

  /** 读人格（走 47801）。 */
  suspend fun persona(): String = withContext(Dispatchers.IO) {
    runCatching {
      val token = authHeader() ?: return@runCatching ""
      val url = mediaBaseUrl() + "/persona"
      val response = http.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute()
      val body = response.body?.string() ?: return@runCatching ""
      val root = kotlinx.serialization.json.Json.parseToJsonElement(body) as JsonObject
      (root["markdown"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: ""
    }.getOrDefault("")
  }

  /** 存人格。 */
  fun savePersona(markdown: String) {
    scope.launch {
      runCatching {
        val token = authHeader() ?: return@runCatching
        val url = mediaBaseUrl() + "/persona"
        val body = buildJsonObject { put("markdown", JsonPrimitive(markdown)) }.toString()
        http.newCall(
          Request.Builder()
            .url(url)
            .header("Authorization", token)
            .post(body.toRequestBody("application/json".toMediaTypeOrNull()))
            .build(),
        ).execute()
      }
    }
  }

    // ---------------- v1.4：对话翻译 / 人格选择题 / 参考模板 ----------------

    /** 拉取译文：chatId 为空 = 全部；dropPending = 语言变更后丢掉旧 target 的「翻译中」。 */
    fun refreshTranslations(chatId: String? = null, dropPending: Boolean = false) {
        if (!connected) return
        val scopeChat = chatId?.takeIf { it.isNotBlank() }
        scope.launch {
            try {
                val token = authHeader() ?: return@launch
                val url = mediaBaseUrl() + "/translations" +
                    (scopeChat?.let { "?chatId=" + URLEncoder.encode(it, "UTF-8") } ?: "")
                http.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute().use { response ->
                    if (response.isSuccessful) {
                        val body = response.body?.string() ?: ""
                        val root = runCatching { Wire.json.parseToJsonElement(body) as? JsonObject }.getOrNull()
                        if (root != null) {
                            val fetched = parseTranslationsPayload(root)
                            _translations.value = mergeFetchedTranslations(
                                current = _translations.value,
                                chatId = scopeChat,
                                fetched = fetched,
                                keepPending = !dropPending,
                            )
                        }
                    }
                }
            } catch (_: Exception) {
                // 译文拉取失败不打扰聊天；重连 / 切会话 / WS 帧会再补
            }
        }
    }

    /**
     * POST /translate/test（Media 47801，Bearer）：测试 DeepSeek 连接；可传未保存的新密钥/地址/模型。
     * 只发固定探针，不发送聊天内容，也不写设置；返回解析好的成功/失败结果。
     */
    suspend fun testDeepSeekConnection(
        apiKey: String? = null,
        baseUrl: String? = null,
        model: String? = null,
    ): Result<DeepSeekTestOutcome> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val url = mediaBaseUrl() + "/translate/test"
            val payload = buildDeepSeekTestRequest(apiKey, baseUrl, model).toString()
            val response = http.newCall(
                Request.Builder().url(url).header("Authorization", token)
                    .post(payload.toRequestBody("application/json".toMediaTypeOrNull())).build(),
            ).execute()
            val text = response.body?.string() ?: ""
            val root = runCatching { Wire.json.parseToJsonElement(text) as? JsonObject }.getOrNull()
            parseDeepSeekTestResponse(response.code, root)
        }
    }
    /**
     * 手动翻译一条消息（POST /translate）：不受 autoTranslate 关闭影响。
     * 已缓存返回；force 重翻；无目标 skipped；插件离线 503 标失败并提示。
     */
    fun requestTranslate(messageId: String, force: Boolean = false) {
        val message = _messages.value.firstOrNull { it.id == messageId }
        if (message == null) {
            onTranslateToast?.invoke("找不到这条消息")
            return
        }
        val conversation = _conversations.value.firstOrNull { it.id == message.chatId }
        if (conversation == null || conversation.kind != "ai" || conversation.effectiveLanguage() == "zh") {
            onTranslateToast?.invoke("只有非中文 AI 对话可以翻译")
            return
        }
        val target = translationTarget(message.sender == "mobile", conversation.effectiveLanguage())
        val chatId = message.chatId
        // 先乐观显示「翻译中…」，等 POST 结果 / WS 帧收敛
        _translations.value = applyTranslationUpdate(
            _translations.value,
            TranslationInfo(messageId = messageId, chatId = chatId, status = "pending", lang = target),
        )
        scope.launch {
            try {
                val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
                val url = mediaBaseUrl() + "/translate"
                val payload = buildJsonObject {
                    put("messageId", JsonPrimitive(messageId))
                    if (force) put("force", JsonPrimitive(true))
                }.toString()
                val response = http.newCall(
                    Request.Builder().url(url).header("Authorization", token)
                        .post(payload.toRequestBody("application/json".toMediaTypeOrNull())).build(),
                ).execute()
                val text = response.body?.string() ?: ""
                val root = runCatching { Wire.json.parseToJsonElement(text) as? JsonObject }.getOrNull()
                if (!response.isSuccessful) {
                    val reason = httpError(root, if (response.code == 503) "翻译服务暂时不可用" else "翻译失败（" + response.code + "）")
                    _translations.value = applyTranslationUpdate(
                        _translations.value,
                        TranslationInfo(messageId = messageId, chatId = chatId, status = "error", lang = target, error = reason),
                    )
                    onTranslateToast?.invoke(reason)
                    return@launch
                }
                val skipped = (root?.get("skipped") as? JsonPrimitive)?.contentOrNull == "true"
                val pending = (root?.get("pending") as? JsonPrimitive)?.contentOrNull == "true"
                val record = (root?.get("translation") as? JsonObject)?.let { parseTranslationRecord(it) }
                when {
                    skipped -> {
                        val current = _translations.value[messageId]
                        if (current == null || current.status == "pending") {
                            _translations.value = _translations.value - messageId
                            onTranslateToast?.invoke("这条不需要翻译")
                        }
                    }
                    record != null -> _translations.value = applyTranslationUpdate(_translations.value, record)
                    pending -> Unit // 保持「翻译中…」，等 WS translation 帧
                    else -> refreshTranslations(chatId)
                }
            } catch (error: Exception) {
                _translations.value = applyTranslationUpdate(
                    _translations.value,
                    TranslationInfo(
                        messageId = messageId,
                        chatId = chatId,
                        status = "error",
                        lang = target,
                        error = error.message ?: "",
                    ),
                )
                onTranslateToast?.invoke("翻译失败：" + (error.message ?: "网络错误"))
            }
        }
    }

    /** 编辑消息后旧译文作废（主机也会发 translation removed / 重新自动翻）。 */
    fun onMessageEdited(messageId: String) {
        _translations.value = removeTranslations(_translations.value, listOf(messageId))
    }

    /** GET /persona/quiz：题库元数据（Media 47801，Bearer）。 */
    suspend fun personaQuizMeta(): Result<PersonaQuizMeta> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val url = mediaBaseUrl() + "/persona/quiz"
            val response = http.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute()
            val text = response.body?.string() ?: ""
            val root = runCatching { Wire.json.parseToJsonElement(text) as? JsonObject }.getOrNull()
            if (!response.isSuccessful) throw IllegalStateException(httpError(root, "读取题库失败（" + response.code + "）"))
            PersonaQuizMeta.fromJson(root ?: throw IllegalStateException("题库数据格式不对"))
                ?: throw IllegalStateException("题库数据格式不对")
        }
    }

    /** POST /persona/quiz：按答案生成人格卡 Markdown（确定性，不调模型）。 */
    suspend fun generatePersona(
        mode: String,
        name: String,
        answers: Map<String, PersonaQuizAnswer>,
        meta: PersonaQuizMeta,
    ): Result<PersonaQuizResult> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val url = mediaBaseUrl() + "/persona/quiz"
            val body = buildPersonaQuizRequest(meta, mode, name, answers).toString()
            val response = http.newCall(
                Request.Builder().url(url).header("Authorization", token)
                    .post(body.toRequestBody("application/json".toMediaTypeOrNull())).build(),
            ).execute()
            val text = response.body?.string() ?: ""
            val root = runCatching { Wire.json.parseToJsonElement(text) as? JsonObject }.getOrNull()
            if (!response.isSuccessful) throw IllegalStateException(httpError(root, "生成人格卡失败（" + response.code + "）"))
            PersonaQuizResult.fromJson(root ?: throw IllegalStateException("生成结果格式不对"))
                ?: throw IllegalStateException("生成结果格式不对")
        }
    }

    /** GET /persona/template（Media 47801，Bearer）→ 原始 Markdown 参考人格卡。 */
    suspend fun personaTemplate(): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val url = mediaBaseUrl() + "/persona/template"
            val response = http.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute()
            val text = response.body?.string() ?: ""
            if (!response.isSuccessful) throw IllegalStateException("读取参考模板失败（" + response.code + "）")
            if (text.isBlank()) throw IllegalStateException("参考模板是空的")
            text
        }
    }

    /** 存全局人格并等保存结果（失败可提示）。 */
    suspend fun savePersonaNow(markdown: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val url = mediaBaseUrl() + "/persona"
            val body = buildJsonObject { put("markdown", JsonPrimitive(markdown)) }.toString()
            val response = http.newCall(
                Request.Builder().url(url).header("Authorization", token)
                    .post(body.toRequestBody("application/json".toMediaTypeOrNull())).build(),
            ).execute()
            if (!response.isSuccessful) throw IllegalStateException("保存失败（" + response.code + "）")
            Unit
        }
    }

    /** 从 `{error}` 里取可读错误，取不到用兜底文案。 */
    private fun httpError(root: JsonObject?, fallback: String): String =
        (root?.get("error") as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() } ?: fallback

    fun resetAvatar(target: String) {
        sendDecoAvatar(target, "")
    }

    private fun sendDecoAvatar(target: String, mediaId: String) {
        send(
            Wire.deco(
                "avatar",
                buildJsonObject {
                    put("target", JsonPrimitive(target))
                    put("mediaId", JsonPrimitive(mediaId))
                },
            ),
        )
    }

    fun requestDeco() {
        // 本机动过装扮就把选择推回去（主机是唯一存储，手机只是缓存）
        if (prefs.decoTouched) {
            sendDeco(
                DecoSelection(
                    enable = prefs.decoEnable,
                    frame = prefs.decoFrame.ifEmpty { null },
                    bubble = prefs.decoBubble.ifEmpty { null },
                    pendants = prefs.decoPendants,
                    background = prefs.decoBackground.ifEmpty { null },
                ),
            )
        }
        send(Wire.deco("get"))
        send(Wire.deco("catalog"))
    }

    /** bundled://deco/x.png → 主机上的实际地址。 */
    fun decoUrl(url: String): String {
        if (url.startsWith("bundled://deco/")) {
            return mediaBaseUrl() + "/deco/" + url.substringAfter("bundled://deco/")
        }
        return url
    }

    /** 让界面显示一条错误。 */
    fun reportError(message: String) {
        _error.value = message
    }

    /** 发一条空间请求。 */
    fun sendSpace(op: String, payload: kotlinx.serialization.json.JsonObject = kotlinx.serialization.json.JsonObject(emptyMap())) {
        android.util.Log.d("WhaleSpace", "send space op=" + op)
        send(Wire.space(op, payload))
    }

    /** 新建 AI 会话：走 space conversation.create，带 v1.4 字段（人格 / 语言 / 关系 / 头像 / 自动翻译）。 */
    fun createConversation(draft: ConversationDraft) {
        sendSpace("conversation.create", draft.createPayload())
    }

    /** 兼容旧调用：只给名字（其余用默认值：中文、自动翻译开、跟随全局人格与头像）。 */
    fun createConversation(title: String) {
        createConversation(ConversationDraft(title = title))
    }

    /**
     * 编辑 AI 会话：走 space conversation.update（全量字段，空串清空 persona/relationship/avatarMediaId）。
     * 本机先乐观更新，主机 pushConversations 回来再以主机为准。
     */
    fun updateConversation(id: String, draft: ConversationDraft) {
        val clean = draft.normalized()
        sendSpace("conversation.update", clean.updatePayload(id))
        val previous = _conversations.value.firstOrNull { it.id == id }
        // 语言变了：旧译文立刻作废（主机推送 conversations 后会再拉一次新 target 的译文）
        if (previous != null && previous.effectiveLanguage() != clean.language) {
            _translations.value = removeTranslationsForChat(_translations.value, id)
        }
        val next = _conversations.value.map { item ->
            if (item.id != id) {
                item
            } else {
                item.copy(
                    title = clean.title,
                    role = clean.role,
                    persona = clean.persona,
                    language = clean.language,
                    relationship = clean.relationship,
                    avatarMediaId = clean.avatarMediaId,
                    autoTranslate = clean.autoTranslate,
                )
            }
        }
        _conversations.value = next
        next.firstOrNull { it.id == id }?.let { runCatching { store.saveConversation(it) } }
    }

    /** 只切自动翻译开关（长按菜单快捷开关）：部分更新，不动其它字段。 */
    fun setAutoTranslate(id: String, enabled: Boolean) {
        sendSpace("conversation.update", autoTranslatePatch(id, enabled))
        val next = _conversations.value.map { if (it.id == id) it.copy(autoTranslate = enabled) else it }
        _conversations.value = next
        next.firstOrNull { it.id == id }?.let { runCatching { store.saveConversation(it) } }
    }

    fun deleteConversation(id: String) {
        _translations.value = removeTranslationsForChat(_translations.value, id)
        sendSpace(
            "conversation.delete",
            kotlinx.serialization.json.JsonObject(mapOf("id" to kotlinx.serialization.json.JsonPrimitive(id))),
        )
    }

    val connected: Boolean get() = _status.value == ClientStatus.Connected
    val paired: Boolean get() = prefs.paired

    fun init() {
        if (disposed.get()) return
        runCatching { store.recoverPendingOutgoing() }.onFailure { error ->
            _error.value = "恢复本地待发送消息失败：" + (error.message ?: "存储错误")
        }
        val stored = store.recent(500)
        _messages.value = stored
        maxSeq = store.maxSeq()
        val conversations = store.conversations().ifEmpty {
            listOf(ConversationInfo("chat", "聊天", "chat"))
        }
        _conversations.value = conversations
        loadCalendarCache()
        scope.launch {
            val wasPaired = prefs.paired
            val saved = prefs.master()
            if (saved != null) {
                master = saved
                // A fresh authenticated channel key is negotiated on every socket.
                channel = null
            } else if (wasPaired) {
                // A missing/corrupt session key cannot authenticate encrypted host frames.
                prefs.clearPairing()
                replaceHttpClientForPin(null)
                _status.value = ClientStatus.Error
                _error.value = "本机会话密钥无效，请重新扫描电脑二维码配对"
                return@launch
            }
            // 已经配对过就直接连，不用用户再点一次
            if (prefs.paired) {
                if (LocalNetworkPermission.isGranted(context)) {
                    connect()
                } else {
                    _status.value = ClientStatus.Idle
                    _error.value = "需要允许「本地网络」权限才能连接电脑；请在系统设置中允许鲸聊访问本地网络"
                }
            }
        }
    }

    fun selectChat(chatId: String) {
        activeChatId = chatId
        // 切会话 / 重新进入时刷新该会话译文（语言变更后旧译文会被替换掉）
        refreshTranslations(chatId)
    }

    fun messagesOf(chatId: String): List<ChatMessage> = _messages.value.filter { it.chatId == chatId }

    // ---------------- 配对 ----------------

    fun pair(payload: PairingPayload) {
        if (disposed.get()) return
        if (!LocalNetworkPermission.isGranted(context)) {
            _error.value = "需要允许「本地网络」权限才能配对电脑；请在系统设置中允许鲸聊访问本地网络"
            _status.value = ClientStatus.Error
            return
        }
        // A prior unpair or host-key mismatch must not leave the next socket disabled.
        closing = false
        retry = 0
        reconnectJob?.cancel()
        reconnectJob = null
        socket?.cancel()
        socket = null
        try {
            // Resolve any lost Keystore alias before storing the new QR's host identity and pin.
            prefs.privateKey()
            secretMigrationReady = true
        } catch (error: Exception) {
            _error.value = "无法恢复本机配对密钥：" + (error.message ?: "密钥存储错误")
            _status.value = ClientStatus.Error
            return
        }
        if (!HostCertificatePinning.isValidFingerprint(payload.tlsCertSha256Fingerprint)) {
            _error.value = "配对二维码中的 TLS 证书指纹无效，请重新扫描"
            _status.value = ClientStatus.Error
            return
        }
        socket?.cancel()
        // Never combine credentials from an older host/device pairing with a newly scanned QR.
        prefs.clearPairing()
        master?.fill(0)
        master = null
        channel = null
        pendingClientNonce = null
        prefs.host = payload.host
        prefs.port = payload.port
        prefs.hostSyncCursor = 0L
        prefs.hostPublicKey = payload.publicKeyBase64
        prefs.tlsCertSha256Fingerprint = payload.tlsCertSha256Fingerprint
        replaceHttpClientForPin(payload.tlsCertSha256Fingerprint)
        if (payload.name.isNotEmpty()) _hostName.value = payload.name
        pendingPairToken = payload.token
        _status.value = ClientStatus.Pairing
        _error.value = null
        openSocket()
    }

    fun unpair() {
        disconnect()
        prefs.clearPairing()
        replaceHttpClientForPin(null)
        master = null
        channel = null
        _translations.value = emptyMap()
        hostConversations = emptyList()
        _status.value = ClientStatus.Idle
    }

    // ---------------- 连接 ----------------

    fun connect() {
        if (disposed.get() || !secretMigrationReady || !prefs.paired) return
        if (!LocalNetworkPermission.isGranted(context)) {
            _status.value = ClientStatus.Error
            _error.value = "需要允许「本地网络」权限才能连接电脑；请在系统设置中允许鲸聊访问本地网络"
            return
        }
        if (_status.value == ClientStatus.Pairing) return
        if (_status.value == ClientStatus.Connecting || _status.value == ClientStatus.Connected) return
        pendingPairToken = null
        closing = false
        _status.value = ClientStatus.Connecting
        _error.value = null
        openSocket()
    }

    /** 下拉刷新：连着就向主机补一次全量历史，断了就直接重连。 */
    fun pullRefresh(): Boolean {
        return when (_status.value) {
            ClientStatus.Connected -> sendOrFalse(Wire.syncRequest(0))
            ClientStatus.Connecting, ClientStatus.Pairing -> false
            else -> {
                pendingPairToken = null
                closing = false
                _status.value = ClientStatus.Connecting
                _error.value = null
                openSocket()
                false
            }
        }
    }

    private fun openSocket() {
        if (disposed.get()) return
        if (!LocalNetworkPermission.isGranted(context)) {
            _error.value = "需要允许「本地网络」权限才能连接电脑；请在系统设置中允许鲸聊访问本地网络"
            _status.value = ClientStatus.Error
            return
        }
        val host = prefs.host
        if (host.isEmpty()) {
            _error.value = "还没填电脑地址"
            _status.value = ClientStatus.Error
            return
        }
        socket?.close(1000, null)
        if (!HostCertificatePinning.isValidFingerprint(prefs.tlsCertSha256Fingerprint)) {
            _error.value = "当前配对信息缺少有效的 TLS 证书指纹，请重新扫描电脑二维码"
            _status.value = ClientStatus.Error
            return
        }
        val request = Request.Builder().url("wss://" + urlHost() + ":" + prefs.port).build()
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (socket !== webSocket || closing) {
                    webSocket.close(1000, "stale-connection")
                    return
                }
                channel = null
                val clientNonce = Crypto.randomBytes(32)
                pendingClientNonce = clientNonce
                val token = pendingPairToken
                if (token != null) {
                    webSocket.send(
                        Wire.pairRequest(
                            token, prefs.deviceName, prefs.publicKeyBase64(),
                            clientNonceBase64 = Base64.encode(clientNonce),
                        ),
                    )
                    return
                }
                val deviceId = prefs.deviceId?.takeIf { it.isNotBlank() }
                val savedMaster = master ?: prefs.master()
                if (deviceId == null || savedMaster == null) {
                    _error.value = "配对身份或密钥缺失，请重新扫码配对"
                    _status.value = ClientStatus.Error
                    webSocket.close(1008, "missing-pairing-identity")
                    return
                }
                master = savedMaster
                val proof = Crypto.createClientHelloProof(savedMaster, deviceId, clientNonce)
                val deletionCheckpoint = store.deletionCheckpoint()
                webSocket.send(
                    Wire.hello(
                        deviceId = deviceId,
                        name = prefs.deviceName,
                        platform = "android",
                        appVersion = "2.1.0",
                        since = prefs.hostSyncCursor,
                        clientNonceBase64 = Base64.encode(clientNonce),
                        proofBase64 = Base64.encode(proof),
                        lastMessageId = store.messageIdAtSeq(prefs.hostSyncCursor),
                        deletionGeneration = deletionCheckpoint.generation,
                        deletionCursor = deletionCheckpoint.sequence,
                        fullSyncPending = store.fullSyncPending(),
                    ),
                )
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (socket !== webSocket || closing) return
                // OkHttp invokes WebSocket message callbacks in wire order. Process each
                // frame in this callback instead of launching independent coroutines:
                // coroutine scheduling can reorder welcome/snapshot pages and break the
                // protocol's ordered state transitions and SQLite checkpoint barriers.
                if (socket !== webSocket || closing) return
                try {
                    handleRaw(text)
                } catch (error: android.database.sqlite.SQLiteException) {
                    // Never ACK a deletion/sync frame whose local transaction failed.
                    // Closing forces a fresh handshake and replay after storage recovers.
                    _error.value = "本地数据库写入失败，正在重新同步：" + (error.message ?: "SQLite error")
                    webSocket.close(1011, "local-persistence-failed")
                } catch (error: ProtocolException) {
                    _error.value = error.message
                    webSocket.close(1008, "handshake-or-protocol-failed")
                } catch (error: Exception) {
                    _error.value = error.message
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket !== webSocket || closing) return
                _status.value = ClientStatus.Idle
                _error.value = "连不上电脑：" + (t.message ?: "网络错误")
                onCalendarDisconnected()
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket !== webSocket || closing) return
                _status.value = ClientStatus.Idle
                onCalendarDisconnected()
                scheduleReconnect()
            }
        })
    }

    private fun scheduleReconnect() {
        if (disposed.get() || closing || !prefs.paired) return
        reconnectJob?.cancel()
        val wait = minOf(15000L, 2000L + retry * 2000L)
        retry += 1
        reconnectJob = scope.launch {
            delay(wait)
            if (!closing && _status.value != ClientStatus.Connected) connect()
        }
    }

    fun disconnect() {
        closing = true
        reconnectJob?.cancel()
        socket?.close(1000, "bye")
        socket = null
        channel = null
        _status.value = ClientStatus.Idle
        onCalendarDisconnected()
    }

    /** 断线时收尾：别再转圈；正在等的写操作明确告诉用户可能没成功；重连后由 welcome 重新拉取。 */
    private fun onCalendarDisconnected() {
        calendarRequested = null
        _calendarLoading.value = false
        if (calendarAwaitingSave || calendarAwaitingOp) {
            finishCalendarOp(false, "和电脑的连接断开了，刚才的操作可能没成功")
        }
    }

    // ---------------- 帧处理 ----------------

    private fun handleRaw(text: String) {
        val element = Wire.json.parseToJsonElement(text) as? JsonObject ?: return
        if (SecureChannel.isEncrypted(element)) {
            val current = channel ?: throw ProtocolException("尚未完成安全握手")
            val clear = try {
                current.open(element)
            } catch (error: ProtocolException) {
                // 计数器对不上（比如主机重启过），直接断开重连，重新握手
                _error.value = error.message
                socket?.close(1001, "resync")
                throw error
            }
            handleFrame(Wire.parse(clear))
            return
        }
        val frame = Wire.parse(text)
        if (channel != null) {
            throw ProtocolException("安全通道建立后拒绝明文业务帧")
        }
        val pendingNonce = pendingClientNonce
        if (pendingNonce == null && frame.type != "error") {
            throw ProtocolException("未发起握手时收到明文帧")
        }
        if (pendingNonce != null) {
            if (frame.type !in setOf("session.init", "pair.ok", "error")) {
                throw ProtocolException("握手完成前拒绝明文业务帧")
            }
            if (frame.type == "pair.ok" && pendingPairToken == null) {
                throw ProtocolException("非配对流程收到 pair.ok")
            }
            if (frame.type == "session.init" && pendingPairToken != null) {
                throw ProtocolException("配对流程收到无效 session.init")
            }
        }
        handleFrame(frame)
    }

    private fun handshakeBytes(frame: Frame, field: String): ByteArray {
        val encoded = frame.str(field) ?: throw ProtocolException("会话握手缺少 " + field)
        return try {
            Base64.decode(encoded)
        } catch (_: Exception) {
            throw ProtocolException("会话握手字段无效：" + field)
        }
    }

    private fun handleFrame(frame: Frame) {
        when (frame.type) {
            "session.init" -> {
                val saved = master ?: prefs.master() ?: throw ProtocolException("缺少长期配对密钥")
                val clientNonce = pendingClientNonce ?: throw ProtocolException("收到过期的会话握手")
                val echoedNonce = handshakeBytes(frame, "clientNonce")
                if (!MessageDigest.isEqual(clientNonce, echoedNonce)) {
                    throw ProtocolException("会话握手随机数不匹配")
                }
                val sessionKey = Crypto.unwrapSessionSecret(
                    saved,
                    clientNonce,
                    handshakeBytes(frame, "nonce"),
                    handshakeBytes(frame, "ciphertext"),
                    handshakeBytes(frame, "tag"),
                )
                master = saved
                channel = SecureChannel(sessionKey, hostSide = false)
                pendingClientNonce = null
            }

            "pair.ok" -> {
                val serverKey = frame.str("serverPublicKey") ?: return
                val deviceId = frame.str("deviceId") ?: return
                // The QR code pins the host identity. Never replace that key with
                // an unauthenticated key supplied by the WebSocket response.
                if (!Crypto.publicKeysMatch(prefs.hostPublicKey, serverKey)) {
                    _error.value = "电脑身份验证失败：返回的公钥与配对二维码不一致，请重新扫码"
                    pendingPairToken = null
                    closing = true
                    prefs.clearPairing()
                    replaceHttpClientForPin(null)
                    master = null
                    channel = null
                    _status.value = ClientStatus.Error
                    socket?.close(1008, "host-key-mismatch")
                    return
                }
                val derived = Crypto.deriveSessionSecret(
                    prefs.privateKey(),
                    Base64.decode(serverKey),
                )
                val clientNonce = pendingClientNonce ?: throw ProtocolException("配对握手缺少客户端随机数")
                val echoedNonce = handshakeBytes(frame, "clientNonce")
                if (!MessageDigest.isEqual(clientNonce, echoedNonce)) {
                    throw ProtocolException("配对握手随机数不匹配")
                }
                val sessionKey = Crypto.unwrapSessionSecret(
                    derived,
                    clientNonce,
                    handshakeBytes(frame, "nonce"),
                    handshakeBytes(frame, "ciphertext"),
                    handshakeBytes(frame, "tag"),
                )
                master = derived
                channel = SecureChannel(sessionKey, hostSide = false)
                pendingClientNonce = null
                prefs.saveMaster(derived)
                prefs.deviceId = deviceId
                prefs.hostPublicKey = serverKey
                pendingPairToken = null
                _status.value = ClientStatus.Connected
                _error.value = null
            }

            "welcome" -> {
                _status.value = ClientStatus.Connected
                _error.value = null
                retry = 0
                frame.str("serverName")?.let { _hostName.value = it }
                val cursor = frame.long("cursor") ?: 0L
                syncTargetCursor = cursor
                syncTargetGeneration = frame.str("deletionGeneration")
                pendingFullSyncReset = frame.bool("fullSyncRequired") == true
                fullSyncPreserveLocalHistory = pendingFullSyncReset && (
                    frame.bool("preserveLocalHistory") == true || cursor < maxSeq
                )
                fullSyncInProgress = pendingFullSyncReset
                if (fullSyncInProgress) store.setFullSyncPending(true)
                pendingWelcomeServices = frame.bool("deletionSyncRequired") == true
                deletionSnapshotAckSent = !pendingWelcomeServices
                fullHistoryPagesComplete = false
                fullSyncCompletionSent = false
                if (pendingFullSyncReset) {
                    syncPageCursor = 0L
                    send(Wire.syncRequest(syncPageCursor))
                } else if (cursor > prefs.hostSyncCursor) {
                    syncPageCursor = prefs.hostSyncCursor
                    send(Wire.syncRequest(syncPageCursor))
                }
                // A 0.4 host gates ordinary requests until the complete deletion
                // snapshot is committed and ACKed; defer reconnect refreshes until then.
                if (!pendingWelcomeServices) requestWelcomeServices()
            }

            "deco" -> {
                android.util.Log.i("WhaleDeco", "收到 deco op=" + frame.str("op"))
                when (frame.str("op")) {
                    "state" -> {
                        // 主机的 deco 帧和 space 同构：payload 里才是 { self, peer }
                        val body = frame.body["payload"] as? JsonObject ?: frame.body
                        val base = mediaBaseUrl()
                        val byUser = mutableMapOf<String, com.whalechat.whalechat.ui.deco.Decoration?>()
                        (body["byUser"] as? JsonObject)?.forEach { (key, value) ->
                            byUser[key] = DecoParser.parse(value as? JsonObject, base)
                        }
                        val avatars = mutableMapOf<String, String>()
                        val rawAvatars = body["avatars"] as? JsonObject
                        if (rawAvatars != null) {
                            for ((ownerKey, ownerValue) in rawAvatars) {
                                val primitive: JsonPrimitive? = ownerValue as? JsonPrimitive
                                val mediaId: String? = primitive?.contentOrNull
                                if (mediaId != null && mediaId.isNotEmpty()) avatars[ownerKey] = mediaId
                            }
                        }
                        _deco.value = DecoState(
                            self = DecoParser.parse(body["self"] as? JsonObject, base),
                            peer = DecoParser.parse(body["peer"] as? JsonObject, base),
                            byUser = byUser,
                            avatars = avatars,
                        )
                        android.util.Log.i(
                            "WhaleDeco",
                            "state self=" + (_deco.value?.self?.bubble?.id ?: "-") + " peer=" + (_deco.value?.peer?.bubble?.id ?: "-"),
                        )
                    }
                    "catalog" -> _decoCatalog.value = frame.body["payload"] as? JsonObject ?: frame.body
                    else -> Unit
                }
            }

            "msg" -> {
                // 主机把消息字段直接放在 body 里
                applyIncoming(ChatMessage.fromJson(frame.body))
            }

            "ack" -> {
                val id = frame.str("messageId") ?: return
                val status = frame.str("status") ?: "delivered"
                store.updateStatus(id, status)
                _messages.value = _messages.value.map { if (it.id == id) it.copy(status = status) else it }
            }

            "space" -> {
                android.util.Log.d("WhaleSpace", "recv space: " + frame.toString().take(160))
                _space.value = frame
            }

            "conversations" -> {
                val list = frame.array("conversations")?.map { ConversationInfo.fromJson(it) } ?: return
                val changed = changedConversationLanguages(hostConversations, list)
                hostConversations = list
                _conversations.value = list
                store.clearConversations()
                list.forEach { store.saveConversation(it) }
                // 语言变了：旧译文不再有效，重新拉一次（丢掉旧 target 的 pending）
                changed.forEach { id -> refreshTranslations(id, dropPending = true) }
            }

            "translation" -> {
                // 译文实时更新：pending / ready / error / removed
                parseTranslationFrame(frame)?.let { incoming ->
                    _translations.value = applyTranslationUpdate(_translations.value, incoming)
                }
            }

            "typing" -> {
                _hostTyping.value = frame.bool("typing") ?: false
            }

            "sync.res" -> {
                val list = frame.array("messages") ?: return
                if (pendingFullSyncReset) {
                    if (!fullSyncPreserveLocalHistory) {
                        // Only clear when the local store is known to have no newer/unique rows.
                        store.clearMessagesForFullSync()
                        _messages.value = emptyList()
                        maxSeq = 0L
                    } else {
                        // The phone may be holding the only surviving copy after host restore.
                        // Merge the host snapshot into local history; never discard that copy.
                        android.util.Log.w("WhaleSync", "Host full sync requested; preserving local history before merge")
                    }
                    pendingFullSyncReset = false
                }
                list.forEach { applyIncoming(ChatMessage.fromJson(it)) }
                // Keep the pagination cursor separate from maxSeq: live message frames
                // may advance maxSeq while older history pages are still being fetched.
                val responseCursor = frame.long("cursor") ?: syncPageCursor
                syncPageCursor = maxOf(syncPageCursor, responseCursor)
                if (frame.bool("hasMore") == true) {
                    send(Wire.syncRequest(syncPageCursor))
                } else {
                    // The last active message may have been deleted. Advance to the
                    // welcome high-water mark so reconnect does not replay the same tail forever.
                    if (syncTargetCursor > maxSeq) {
                        maxSeq = syncTargetCursor
                        store.advanceMessageCursor(syncTargetCursor)
                    }
                    // Keep the durable pending marker until the host confirms this
                    // final page. If the process dies before the ACK, reconnect repeats full sync.
                    if (fullSyncInProgress) {
                        fullHistoryPagesComplete = true
                        sendFullSyncCompleteIfReady()
                    } else {
                        // Persist only the Host-confirmed cursor. Local-only rows may
                        // have larger seq values and must never advance this checkpoint.
                        prefs.hostSyncCursor = syncTargetCursor
                        // 全量同步完：译文可能因编辑 / 删除 / 语言变更变了，重新对一次
                        refreshTranslations(null)
                    }
                }
            }

            "sync.complete.ack" -> {
                val generation = frame.str("generation")
                val cursor = frame.long("cursor")
                if (fullSyncInProgress && generation != null &&
                    generation == syncTargetGeneration && cursor == syncTargetCursor) {
                    store.setFullSyncPending(false)
                    prefs.hostSyncCursor = syncTargetCursor
                    fullSyncInProgress = false
                    syncTargetGeneration = null
                    flushPendingWelcomeServices()
                }
            }

            "delete" -> {
                val id = frame.str("messageId") ?: return
                store.delete(id)
                _messages.value = _messages.value.filterNot { it.id == id }
                _translations.value = removeTranslations(_translations.value, listOf(id))
                send(Wire.deletionsAck(listOf(id)))
            }

            "deletions" -> {
                // 主机重连后补发的「删过的 id」：断线期间在电脑上删掉的消息，
                // 本地还留着的话这里一次清掉，不然两边永远对不上
                val ids = (frame.body["ids"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    ?: emptyList()
                if (ids.isNotEmpty()) {
                    store.deleteMany(ids)
                    val drop = ids.toSet()
                    _messages.value = _messages.value.filterNot { it.id in drop }
                    _translations.value = removeTranslations(_translations.value, drop)
                    // Ack only after the local database and UI have applied these deletions.
                    send(Wire.deletionsAck(ids))
                }
            }

            "deletion.snapshot" -> handleDeletionSnapshot(frame)

            "calendar" -> handleCalendarFrame(frame)

            "deepseek-status" -> {
                val payload = frame.obj("status") ?: return
                parseDeepSeekStatus(payload)?.let { _deepSeekStatus.value = it }
            }

            "call" -> onCall?.invoke(frame)

            "ping" -> send(Wire.pong())

            "error" -> {
                _error.value = frame.str("message") ?: "出错了"
                if (frame.str("code") == "unpaired") _status.value = ClientStatus.Error
            }
        }
    }

    /** Apply a complete paged deletion snapshot and ACK only after the final SQLite commit. */
    private fun handleDeletionSnapshot(frame: Frame) {
        pendingWelcomeServices = true
        deletionSnapshotAckSent = false
        fullSyncCompletionSent = false
        val snapshotId = frame.str("snapshotId") ?: return
        val generation = frame.str("generation") ?: return
        val through = frame.long("through") ?: return
        val page = frame.int("page") ?: return
        val pages = frame.int("pages") ?: return
        val ids = (frame.body["ids"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            ?: emptyList()
        val result = deletionSnapshotAccumulator.apply(
            DeletionSnapshotPage(
                snapshotId = snapshotId,
                generation = generation,
                through = through,
                page = page,
                pages = pages,
                ids = ids,
            ),
        ) { batch ->
            // The final page's deletions and the new host cursor commit atomically.
            // The accumulator only marks a page received after this transaction succeeds.
            store.applyDeletionBatch(
                batch.ids,
                checkpointGeneration = batch.checkpointGeneration,
                checkpointSequence = batch.checkpointSequence,
            )
        }
        when (result) {
            DeletionSnapshotResult.Ignored -> return
            is DeletionSnapshotResult.Duplicate -> {
                send(Wire.deletionSnapshotAck(result.snapshotId, result.generation, result.through))
                deletionSnapshotAckSent = true
                sendFullSyncCompleteIfReady()
                flushPendingWelcomeServices()
            }
            is DeletionSnapshotResult.Applied -> {
                val drop = result.batch.ids.toSet()
                if (drop.isNotEmpty()) {
                    _messages.value = _messages.value.filterNot { it.id in drop }
                    _translations.value = removeTranslations(_translations.value, drop)
                }
                if (result.completed) {
                    send(Wire.deletionSnapshotAck(snapshotId, generation, through))
                    deletionSnapshotAckSent = true
                    sendFullSyncCompleteIfReady()
                    flushPendingWelcomeServices()
                }
            }
        }
    }

    private fun sendFullSyncCompleteIfReady() {
        if (!fullSyncInProgress || !fullHistoryPagesComplete || !deletionSnapshotAckSent || fullSyncCompletionSent) return
        val generation = syncTargetGeneration ?: return
        if (sendOrFalse(Wire.syncComplete(generation, syncTargetCursor))) {
            fullSyncCompletionSent = true
        }
    }

    private fun flushPendingWelcomeServices() {
        if (!pendingWelcomeServices || fullSyncInProgress || !deletionSnapshotAckSent) return
        pendingWelcomeServices = false
        requestWelcomeServices()
    }

    private fun requestWelcomeServices() {
        requestDeco()
        // 断线重连后空间那一屏不会自动再问一次，会让「正在加载动态…」一直挂着
        sendSpace("list")
        // 日历：按当前范围（或默认范围）补拉一次
        onCalendarConnected()
        // 翻译：重连后重新拉一次当前有效的译文
        refreshTranslations(null)
        // DeepSeek 官方服务状态：重连后重新取一次（主机侧有缓存，不等网络）
        requestDeepSeekStatus()
    }

    /** 处理 type="calendar" 帧：op + payload（state / refresh / saved / error）。 */
    private fun handleCalendarFrame(frame: Frame) {
        val payload = frame.body["payload"] as? JsonObject ?: frame.body
        when (frame.str("op")) {
            "state" -> {
                val state = CalendarState.fromJson(payload) ?: return
                val requested = calendarRequested
                val range = CalendarRange(state.from, state.to)
                if (requested != null && requested != range) {
                    // 过期响应（比如启动时默认范围的回包晚到）：忽略，别把正在看的月份覆盖掉
                    return
                }
                calendarRequested = range
                _calendar.value = state
                _calendarRange.value = range
                _calendarLoading.value = false
                prefs.calendarCache = state.toJson().toString()
                runCatching { CalendarAlarms.schedule(context, state) }
                android.util.Log.i(
                    "WhaleCalendar",
                    "state " + state.from + ".." + state.to + " items=" + state.items.size + " undated=" + state.undated.size + " diaries=" + state.diaries.size,
                )
            }

            "refresh" -> {
                // 主机确认有改动；若正在等写操作结果，也把 refresh 当作成功信号（兼容只广播 refresh 的情况）
                if (calendarAwaitingSave || calendarAwaitingOp) finishCalendarOp(true)
                scheduleCalendarRefresh()
            }

            "saved" -> {
                val ok = payload.calBool("ok") ?: true
                if (ok) {
                    finishCalendarOp(true)
                    scheduleCalendarRefresh(120)
                } else {
                    finishCalendarOp(false, payload.calString("message") ?: "保存失败，请稍后再试")
                }
            }

            "error" -> {
                val message = payload.calString("message") ?: "日历操作失败，请稍后再试"
                finishCalendarOp(false, message)
                // 乐观更新可能和主机不一致，出错后拉一次最新状态
                scheduleCalendarRefresh(150)
            }

            else -> android.util.Log.i("WhaleCalendar", "收到未知 calendar op=" + frame.str("op"))
        }
    }

    private fun applyIncoming(message: ChatMessage) {
        store.upsert(message)
        maxSeq = maxOf(maxSeq, message.seq)
        val current = _messages.value
        val index = current.indexOfFirst { it.id == message.id }
        if (index < 0 && message.sender != "mobile") {
            if (message.type != "system") onIncoming?.invoke(message)
        }
        val next = if (index >= 0) {
            current.toMutableList().also { it[index] = message }
        } else {
            (current + message).toMutableList()
        }
        next.sortWith(compareBy({ if (it.seq == 0L) Long.MAX_VALUE else it.seq }, { it.ts }))
        _messages.value = next.toList()
    }

    private fun send(text: String) {
        sendOrFalse(text)
    }

    /** 发帧，返回是否真的发出去了（断线时返回 false）。 */
    private fun sendOrFalse(text: String): Boolean {
        if (disposed.get()) return false
        val ws = socket ?: return false
        return try {
            val current = channel
            if (current == null) ws.send(text) else ws.send(current.seal(text).toString())
            true
        } catch (error: Exception) {
            false
        }
    }

    // ---------------- 发送 ----------------

    fun sendText(text: String) {
        val value = text.trim()
        if (value.isEmpty()) return
        persistOutgoing(ChatMessage.text(activeChatId, value))
    }

    fun sendSticker(stickerId: String) {
        val message = ChatMessage(
            id = "m_" + System.currentTimeMillis().toString(36),
            chatId = activeChatId,
            sender = "mobile",
            ts = System.currentTimeMillis(),
            seq = 0L,
            type = "sticker",
            payload = kotlinx.serialization.json.buildJsonObject {
                put("stickerId", kotlinx.serialization.json.JsonPrimitive(stickerId))
            },
            status = "sending",
        )
        persistOutgoing(message)
    }

    private fun persistOutgoing(message: ChatMessage) {
        val pending = message.copy(status = "sending")
        try {
            // Persist first: a process death or lost socket after this point must not
            // erase the outgoing message. The host deduplicates retries by message ID.
            store.upsert(pending)
        } catch (error: Exception) {
            val reason = "本地存储失败，消息未发送：" + (error.message ?: error.javaClass.simpleName)
            _error.value = reason
            onSendError?.invoke(reason)
            return
        }
        _messages.value = _messages.value.filterNot { it.id == pending.id } + pending
        if (!sendOrFalse(Wire.message(pending).toString())) {
            val failed = pending.copy(status = "failed")
            _messages.value = _messages.value.map { if (it.id == failed.id) failed else it }
            runCatching { store.upsert(failed) }.onFailure { error ->
                val reason = "消息已保存在本机，但发送状态写入失败：" + (error.message ?: error.javaClass.simpleName)
                _error.value = reason
                onSendError?.invoke(reason)
            }
        } else {
            watchAck(pending.id, ackTimeoutMs(pending))
        }
    }

    /**
     * 收不到回执多久判失败：纯文字 10 秒；带 URL 的文本可能触发主机抓卡片/下载文件/视频（最多约 25 秒），
     * 放宽到 35 秒，避免文件还没下完就变「发送失败」。
     */
    private fun ackTimeoutMs(message: ChatMessage): Long =
        if (message.type == "text" && textMayContainLink(message.text())) 35_000L else 10_000L

    /** 10 秒（带 URL 的文本 35 秒）还没收到回执就当失败，让用户能点重发。 */
    private fun watchAck(messageId: String, timeoutMs: Long = 10_000L) {
        scope.launch {
            delay(timeoutMs)
            val current = _messages.value.firstOrNull { it.id == messageId } ?: return@launch
            if (current.status == "sending") update(messageId, current.copy(status = "failed"))
        }
    }

    /** 失败的消息重发一次。 */
    fun retry(message: ChatMessage) {
        val sending = message.copy(status = "sending")
        update(message.id, sending)
        if (!sendOrFalse(Wire.message(sending).toString())) {
            update(message.id, sending.copy(status = "failed"))
        } else {
            watchAck(message.id, ackTimeoutMs(sending))
        }
    }

    private fun update(id: String, next: ChatMessage) {
        store.upsert(next)
        _messages.value = _messages.value.map { if (it.id == id) next else it }
    }

    fun search(query: String): List<ChatMessage> {
        if (query.isBlank()) return emptyList()
        return store.search(query.trim())
    }

    fun sendImage(bytes: ByteArray, name: String, mime: String) {
        scope.launch {
            try {
                val id = upload(bytes, name, mime)
                persistOutgoing(
                    ChatMessage.media(activeChatId, "image", id, name, bytes.size.toLong(), mime),
                )
            } catch (error: Exception) {
                _error.value = "发送图片失败：" + (error.message ?: "")
            }
        }
    }

    fun sendFile(bytes: ByteArray, name: String, mime: String) {
        scope.launch {
            try {
                val id = upload(bytes, name, mime)
                persistOutgoing(ChatMessage.media(activeChatId, "file", id, name, bytes.size.toLong(), mime))
            } catch (error: Exception) {
                _error.value = "发送文件失败：" + (error.message ?: "")
            }
        }
    }

    fun sendVideo(bytes: ByteArray, name: String, mime: String, durationMs: Long) {
        scope.launch {
            try {
                val id = upload(bytes, name, mime)
                persistOutgoing(
                    ChatMessage.media(activeChatId, "video", id, name, bytes.size.toLong(), mime, durationMs = durationMs),
                )
            } catch (error: Exception) {
                _error.value = "发送视频失败：" + (error.message ?: "")
            }
        }
    }

    /** 媒体发送失败时回调（由界面弹 Toast），默认把错误写进 error 状态。 */
    var onSendError: ((String) -> Unit)? = null

    fun sendVoice(bytes: ByteArray, durationMs: Long, mime: String = "audio/mp4") {
        scope.launch {
            try {
                val id = upload(bytes, "voice.m4a", mime)
                persistOutgoing(
                    ChatMessage.media(activeChatId, "voice", id, "voice.m4a", bytes.size.toLong(), mime, durationMs = durationMs),
                )
            } catch (error: Exception) {
                val reason = "发语音失败：" + (error.message ?: "未知错误")
                _error.value = reason
                onSendError?.invoke(reason)
            }
        }
    }

    // ---------------- 媒体 ----------------

    fun authHeader(): String? {
        val current = master ?: prefs.master() ?: return null
        return "Bearer " + Base64.encode(Crypto.deriveMediaToken(current))
    }

    fun mediaUrl(mediaId: String): String = mediaBaseUrl() + "/media/" + mediaId

    /** Download media via the same QR-pinned OkHttp client used by other app media paths. */
    fun downloadMediaBytes(mediaId: String): ByteArray? {
        if (!mediaId.matches(Regex("^[A-Za-z0-9_-]{1,128}$"))) return null
        val token = authHeader() ?: return null
        val request = Request.Builder()
            .url(mediaUrl(mediaId))
            .header("Authorization", token)
            .get()
            .build()
        return runCatching {
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val body = response.body ?: return@use null
                if (body.contentLength() > 15L * 1024L * 1024L) return@use null
                body.bytes()
            }
        }.getOrNull()
    }

    suspend fun upload(bytes: ByteArray, name: String, mime: String): String = withContext(Dispatchers.IO) {
        val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
        val url = mediaBaseUrl() +
            "/upload?name=" + URLEncoder.encode(name, "UTF-8") +
            "&mime=" + URLEncoder.encode(mime, "UTF-8")
        val request = Request.Builder()
            .url(url)
            .header("Authorization", token)
            .post(bytes.toRequestBody(mime.toMediaTypeOrNull()))
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IllegalStateException("上传失败 " + response.code)
            val body = response.body?.string() ?: throw IllegalStateException("上传没有返回")
            val json = Wire.json.parseToJsonElement(body).jsonObject
            json["id"].toString().trim('"')
        }
    }

    /** 下载到缓存目录；以内容哈希校验，避免残缺文件或错误缓存被当作有效媒体。 */
    suspend fun download(mediaId: String, name: String): File = withContext(Dispatchers.IO) {
        if (!mediaId.matches(Regex("^[a-f0-9]{64}$"))) {
            throw IllegalArgumentException("媒体 ID 无效")
        }
        // 不把服务端文件名拼入路径，避免路径分隔符和同名文件造成缓存错配。
        val target = File(context.cacheDir, "media_" + mediaId)
        if (target.isFile && target.length() > 0 && sha256File(target) == mediaId) {
            return@withContext target
        }
        target.delete()
        val temporary = File(context.cacheDir, "media_" + mediaId + ".part")
        temporary.delete()
        try {
            val token = authHeader() ?: throw IllegalStateException("还没有和电脑配对")
            val request = Request.Builder().url(mediaUrl(mediaId)).header("Authorization", token).build()
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) throw IllegalStateException("下载失败 " + response.code)
                val body = response.body ?: throw IllegalStateException("下载内容为空")
                val digest = MessageDigest.getInstance("SHA-256")
                temporary.outputStream().buffered().use { output ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            digest.update(buffer, 0, count)
                            output.write(buffer, 0, count)
                        }
                    }
                }
                val actual = digest.digest().joinToString("") { "%02x".format(it) }
                if (actual != mediaId) throw IllegalStateException("媒体完整性校验失败")
            }
            if (!temporary.renameTo(target)) {
                throw IllegalStateException("无法保存媒体缓存")
            }
            target
        } catch (error: Exception) {
            temporary.delete()
            throw error
        }
    }

    private fun sha256File(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(32 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun markRead() {
        val mine = _messages.value.filter { it.sender != "mobile" && it.status != "read" }
        if (mine.isEmpty()) return
        mine.forEach { message ->
            store.updateStatus(message.id, "read")
            send(Wire.ack(message.id, "read"))
        }
        _messages.value = _messages.value.map {
            if (it.sender != "mobile") it.copy(status = "read") else it
        }
    }

    /** 通话信令：offer / answer / ice / bye。 */
    fun sendCall(callId: String, signal: String, media: String, sdp: String? = null, candidate: String? = null) {
        val body = kotlinx.serialization.json.buildJsonObject {
            put("callId", kotlinx.serialization.json.JsonPrimitive(callId))
            put("signal", kotlinx.serialization.json.JsonPrimitive(signal))
            put("media", kotlinx.serialization.json.JsonPrimitive(media))
            if (sdp != null) put("sdp", kotlinx.serialization.json.JsonPrimitive(sdp))
            if (candidate != null) put("candidate", kotlinx.serialization.json.JsonPrimitive(candidate))
        }
        send(Wire.frame("call", body).toString())
    }

    fun sendTyping(typing: Boolean) {
        if (!connected) return
        send(Wire.typing(activeChatId, typing))
    }

    fun deleteMessage(id: String) {
        store.delete(id)
        _messages.value = _messages.value.filterNot { it.id == id }
        _translations.value = removeTranslations(_translations.value, listOf(id))
    }

    /** 多选删除：先告诉主机，再清本机；主机不回推的话下次同步还会把它拉回来 */
    fun deleteMessages(ids: Collection<String>) {
        if (ids.isEmpty()) return
        val drop = ids.toSet()
        val chatId = activeChatId
        if (connected) drop.forEach { send(Wire.delete(it, chatId)) }
        store.deleteMany(drop)
        _messages.value = _messages.value.filterNot { it.id in drop }
        _translations.value = removeTranslations(_translations.value, drop)
    }

    fun clearError() {
        _error.value = null
    }

    /** 请求主机下发当前 DeepSeek 服务状态（首次连接 / 进聊天页时）。 */
    fun requestDeepSeekStatus() {
        if (connected) send(Wire.deepSeekStatus("get"))
    }

    /** 手动刷新 DeepSeek 服务状态：结果由主机广播的 deepseek-status 帧回来。 */
    fun refreshDeepSeekStatus() {
        if (connected) send(Wire.deepSeekStatus("refresh"))
    }

    /** Final release for owners that discard this client; disconnect() remains reusable. */
    fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        closing = true
        reconnectJob?.cancel()
        reconnectJob = null
        socket?.cancel()
        socket = null
        channel = null
        master?.fill(0)
        master = null
        pendingPairToken = null
        _status.value = ClientStatus.Idle
        onCalendarDisconnected()
        rootJob.cancel()
        imageLoader.shutdown()
        http.dispatcher.cancelAll()
        http.dispatcher.executorService.shutdown()
        http.connectionPool.evictAll()
    }
}
