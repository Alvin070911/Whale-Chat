package com.whalechat.whalechat.net

import android.content.Context
import android.graphics.Bitmap
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.whalechat.whalechat.data.AppPrefs
import com.whalechat.whalechat.data.MessageStore
import com.whalechat.whalechat.protocol.Base64
import com.whalechat.whalechat.protocol.ChatMessage
import com.whalechat.whalechat.protocol.Crypto
import com.whalechat.whalechat.protocol.PairingPayload
import com.whalechat.whalechat.protocol.SecureChannel
import com.whalechat.whalechat.protocol.Wire
import coil.Coil
import coil.request.ImageRequest
import coil.request.SuccessResult
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okio.Buffer
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class WhaleClientDeletionSyncInstrumentedTest {
    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun startPinnedTlsServer(server: MockWebServer, prefs: AppPrefs) {
        // Use a test-only server certificate with the same required EKU, key usage,
        // SAN and non-CA constraints as the production Host TLS identity.
        val certificatePem = InstrumentationRegistry.getInstrumentation().context.assets
            .open("whalechat-android-test-held.pem")
            .bufferedReader()
            .use { it.readText() }
        val certificate = HeldCertificate.decode(certificatePem)
        val serverCertificates = HandshakeCertificates.Builder()
            .heldCertificate(certificate)
            .build()
        // Bind explicitly to the same IPv4 loopback address used by the Android client.
        // MockWebServer's platform-selected loopback may otherwise differ (IPv4 vs IPv6).
        server.useHttps(serverCertificates.sslSocketFactory(), false)
        server.start(InetAddress.getByName("127.0.0.1"), 0)

        val fingerprint = MessageDigest.getInstance("SHA-256")
            .digest(certificate.certificate.encoded)
            .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
        prefs.host = "127.0.0.1"
        prefs.port = server.port
        prefs.tlsCertSha256Fingerprint = fingerprint
    }

    private fun message(id: String, sequence: Long) = ChatMessage(
        id = id,
        chatId = "chat",
        sender = "host",
        ts = sequence * 1000L,
        seq = sequence,
        type = "text",
        payload = buildJsonObject { put("text", JsonPrimitive("sync-$id")) },
    )

    private fun frame(type: String, body: String): String =
        """{"v":1,"type":"$type","body":$body}"""

    private fun establishSession(webSocket: WebSocket, helloText: String, master: ByteArray): SecureChannel {
        val hello = JSONObject(helloText)
        val clientNonce = Base64.decode(hello.getJSONObject("body").getString("clientNonce"))
        val sessionKey = Crypto.randomBytes(64)
        val wrappingKey = Crypto.hkdfSha256(
            master,
            ByteArray(0),
            "whalechat/session-wrap/v2".toByteArray(Charsets.UTF_8),
            32,
        )
        val nonce = Crypto.randomBytes(12)
        val (ciphertext, tag) = Crypto.gcmEncrypt(wrappingKey, nonce, sessionKey, clientNonce)
        val body = JSONObject()
            .put("clientNonce", Base64.encode(clientNonce))
            .put("nonce", Base64.encode(nonce))
            .put("ciphertext", Base64.encode(ciphertext))
            .put("tag", Base64.encode(tag))
        webSocket.send(frame("session.init", body.toString()))
        return SecureChannel(sessionKey, hostSide = true)
    }

    private fun secureFrame(channel: SecureChannel, type: String, body: String): String =
        channel.seal(frame(type, body)).toString()

    private fun incomingType(text: String, channel: SecureChannel?): String {
        val json = runCatching { Wire.json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return ""
        val clear = if (SecureChannel.isEncrypted(json)) {
            channel?.open(json) ?: return ""
        } else {
            text
        }
        return runCatching { JSONObject(clear).optString("type") }.getOrDefault("")
    }

    @Test
    fun websocketSnapshotIsCommittedBeforeAckAndReconnectRefreshRequests() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val ack = CountDownLatch(1)
        val services = CountDownLatch(1)
        val helloSeen = CountDownLatch(1)
        val types = CopyOnWriteArrayList<String>()
        val earlyServiceRequest = AtomicBoolean(false)
        val serverSocket = AtomicReference<WebSocket?>(null)
        val ackSeen = AtomicBoolean(false)
        val serverChannel = AtomicReference<SecureChannel?>(null)
        val master = ByteArray(64) { (it + 1).toByte() }
        val prefs = AppPrefs(context)
        prefs.clearPairing()

        val store = MessageStore(context)
        store.upsert(message("must-be-deleted", 1L))
        var clientToDispose: WhaleClient? = null

        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                            serverSocket.set(webSocket)
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            var type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                            if (type == "hello") {
                                helloSeen.countDown()
                                val channel = establishSession(webSocket, text, master)
                                serverChannel.set(channel)
                                webSocket.send(secureFrame(channel, "welcome", """{"cursor":1,"deletionSyncRequired":true,"fullSyncRequired":false}"""))
                                // Deliver pages out of order only after the client hello.
                                webSocket.send(secureFrame(channel, "deletion.snapshot", """{"snapshotId":"snapshot-live","generation":"gen-live","through":7,"page":1,"pages":2,"ids":["other-deleted"]}"""))
                                webSocket.send(secureFrame(channel, "deletion.snapshot", """{"snapshotId":"snapshot-live","generation":"gen-live","through":7,"page":0,"pages":2,"ids":["must-be-deleted"]}"""))
                                return
                            }
                            type = incomingType(text, serverChannel.get())
                            if (type.isBlank()) return
                            types.add(type)
                            if (type == "deletion.snapshot.ack") {
                                ackSeen.set(true)
                                ack.countDown()
                            } else if (type in setOf("deco", "space", "calendar", "translation") && !ackSeen.get()) {
                                earlyServiceRequest.set(true)
                            }
                            if (type == "calendar") services.countDown()
                        }
                    },
                ),
            )
            startPinnedTlsServer(server, prefs)
            val client = WhaleClient(context, prefs, store)
            clientToDispose = client
            prefs.deviceId = "instrumented-device"
            prefs.hostPublicKey = "pinned-test-host-key"
            prefs.saveMaster(master)

            client.connect()
            assertTrue("client hello was not received; clientError=${client.error.value}; status=${client.status.value}; requests=${server.requestCount}", helloSeen.await(20, TimeUnit.SECONDS))
            assertTrue(
                "client must ACK only after applying all snapshot pages; error=" + client.error.value,
                ack.await(20, TimeUnit.SECONDS),
            )
            assertTrue("post-welcome service refresh should run after ACK", services.await(10, TimeUnit.SECONDS))
            assertFalse("deletion cursor must be committed before ACK", earlyServiceRequest.get())
            assertEquals("gen-live", store.deletionCheckpoint().generation)
            assertEquals(7L, store.deletionCheckpoint().sequence)
            assertFalse(store.recent(20).any { it.id == "must-be-deleted" })
            assertTrue(types.indexOf("deletion.snapshot.ack") in 0 until types.indexOf("calendar"))
        } finally {
            clientToDispose?.dispose()
            serverSocket.get()?.close(1000, "test-complete")
            store.close()
            runCatching { server.shutdown() }
            context.deleteDatabase("whalechat.db")
            prefs.clearPairing()
        }
    }
    @Test
    fun sqliteFailureClosesSocketWithoutAcknowledgingUncommittedDeletionSnapshot() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val hello = CountDownLatch(1)
        val closing = CountDownLatch(1)
        val ack = AtomicBoolean(false)
        val closeCode = AtomicReference<Int?>(null)
        val serverChannel = AtomicReference<SecureChannel?>(null)
        val master = ByteArray(64) { (it + 1).toByte() }
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        store.upsert(message("must-remain-until-commit", 1L))
        store.writableDatabase.execSQL(
            """CREATE TRIGGER fail_snapshot_delete BEFORE DELETE ON messages
                WHEN OLD.id = 'must-remain-until-commit'
                BEGIN SELECT RAISE(ABORT, 'simulated storage write failure'); END""".trimIndent(),
        )
        var clientToDispose: WhaleClient? = null

        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            var type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                            if (type == "hello") {
                                hello.countDown()
                                val channel = establishSession(webSocket, text, master)
                                serverChannel.set(channel)
                                webSocket.send(secureFrame(channel, "welcome", """{"cursor":1,"deletionSyncRequired":true,"fullSyncRequired":false}"""))
                                webSocket.send(
                                    secureFrame(
                                        channel,
                                        "deletion.snapshot",
                                        """{"snapshotId":"storage-failure","generation":"storage-gen","through":9,"page":0,"pages":1,"ids":["must-remain-until-commit"]}""",
                                    ),
                                )
                            } else {
                                type = incomingType(text, serverChannel.get())
                                if (type == "deletion.snapshot.ack") ack.set(true)
                            }
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            closeCode.set(code)
                            closing.countDown()
                            webSocket.close(code, reason)
                        }
                    },
                ),
            )
            startPinnedTlsServer(server, prefs)
            val client = WhaleClient(context, prefs, store)
            clientToDispose = client
            prefs.deviceId = "storage-failure-device"
            prefs.hostPublicKey = "pinned-test-host-key"
            prefs.saveMaster(master)

            client.connect()
            assertTrue("client hello was not received; clientError=${client.error.value}; status=${client.status.value}; requests=${server.requestCount}", hello.await(20, TimeUnit.SECONDS))
            val errorDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
            while (!client.error.value.orEmpty().contains("本地数据库写入失败") && System.nanoTime() < errorDeadline) {
                Thread.sleep(25)
            }
            assertTrue("SQLite failure was not surfaced by the client: " + client.error.value,
                client.error.value.orEmpty().contains("本地数据库写入失败"))
            assertTrue("client did not send a WebSocket close frame after SQLite failure",
                closing.await(10, TimeUnit.SECONDS))
            assertEquals(1011, closeCode.get())
            assertFalse("must never ACK a deletion snapshot whose local commit failed", ack.get())
            assertEquals("must-remain-until-commit", store.recent(10).single().id)
            assertEquals(0L, store.deletionCheckpoint().sequence)
        } finally {
            clientToDispose?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun repeatedConnectIsIdempotentAndExplicitReconnectWorksAfterDisconnect() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        // Only the first hello is expected before this test explicitly disconnects
        // and cancels the automatic retry; the second hello belongs to the later connect().
        val helloCount = CountDownLatch(1)
        val requests = java.util.concurrent.atomic.AtomicInteger(0)
        val master = ByteArray(64) { (it + 1).toByte() }
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        var clientToDispose: WhaleClient? = null

        try {
            repeat(2) {
                server.enqueue(
                    MockResponse().withWebSocketUpgrade(
                        object : WebSocketListener() {
                            override fun onMessage(webSocket: WebSocket, text: String) {
                                val type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                                if (type == "hello") {
                                    val number = requests.incrementAndGet()
                                    helloCount.countDown()
                                    if (number == 1) webSocket.close(1001, "simulate-first-network-loss")
                                }
                            }
                        },
                    ),
                )
            }
            startPinnedTlsServer(server, prefs)
            val client = WhaleClient(context, prefs, store)
            clientToDispose = client
            prefs.deviceId = "reconnect-device"
            prefs.hostPublicKey = "pinned-test-host-key"
            prefs.saveMaster(master)

            client.connect()
            client.connect()
            assertFalse("pull refresh must not open another socket while connecting", client.pullRefresh())
            assertTrue("first WebSocket hello was not received; clientError=${client.error.value}; status=${client.status.value}; requests=${server.requestCount}", helloCount.await(20, TimeUnit.SECONDS))
            Thread.sleep(300)
            client.disconnect()
            Thread.sleep(2_500)
            assertEquals("duplicate connect or canceled retry opened an extra WebSocket", 1, server.requestCount)

            client.connect()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
            while (server.requestCount < 2 && System.nanoTime() < deadline) Thread.sleep(50)
            assertEquals("explicit reconnect after disconnect should create one fresh socket", 2, server.requestCount)
        } finally {
            clientToDispose?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun unpairAndHostIdentityMismatchBothAllowASecondPairingAttempt() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val firstPairRequest = CountDownLatch(1)
        val secondPairRequest = CountDownLatch(1)
        val requestCount = java.util.concurrent.atomic.AtomicInteger(0)
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        var clientToDispose: WhaleClient? = null

        try {
            repeat(2) { attempt ->
                server.enqueue(
                    MockResponse().withWebSocketUpgrade(
                        object : WebSocketListener() {
                            override fun onMessage(webSocket: WebSocket, text: String) {
                                val type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                                if (type != "pair.request") return
                                val number = requestCount.incrementAndGet()
                                if (number == 1) {
                                    firstPairRequest.countDown()
                                    val wrongHostKey = Base64.encode(ByteArray(32) { (it + 9).toByte() })
                                    webSocket.send(
                                        frame(
                                            "pair.ok",
                                            JSONObject()
                                                .put("deviceId", "wrong-host-device")
                                                .put("serverPublicKey", wrongHostKey)
                                                .toString(),
                                        ),
                                    )
                                } else if (number == 2) {
                                    secondPairRequest.countDown()
                                }
                            }
                        },
                    ),
                )
            }
            startPinnedTlsServer(server, prefs)
            val client = WhaleClient(context, prefs, store)
            clientToDispose = client

            // Capture the QR payload before unpairing: the QR is an independent
            // source of trust, while unpair must erase the locally persisted old pin.
            val qrTlsFingerprint = prefs.tlsCertSha256Fingerprint
                ?: error("TLS test fixture did not create a QR fingerprint")
            assertTrue("TLS test fixture fingerprint must be valid",
                HostCertificatePinning.isValidFingerprint(qrTlsFingerprint))
            val qrHostKey = Base64.encode(ByteArray(32) { (it + 1).toByte() })
            val payload = PairingPayload(
                host = "127.0.0.1",
                port = server.port,
                token = "first-pair-token",
                publicKeyBase64 = qrHostKey,
                tlsCertSha256Fingerprint = qrTlsFingerprint,
                name = "Test Host",
            )

            // Explicit unpair closes the previous connection state and clears its
            // persisted pin. A fresh scan must still supply the independent QR pin.
            client.unpair()
            assertTrue("unpair must clear the persisted TLS pin",
                prefs.tlsCertSha256Fingerprint == null)
            client.pair(payload)
            assertTrue("pair after unpair did not send pair.request; clientError=${client.error.value}; status=${client.status.value}; requests=${server.requestCount}; host=${prefs.host}; port=${prefs.port}; pinValid=${HostCertificatePinning.isValidFingerprint(prefs.tlsCertSha256Fingerprint)}", firstPairRequest.await(20, TimeUnit.SECONDS))

            val mismatchDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (client.error.value?.contains("公钥与配对二维码不一致") != true &&
                System.nanoTime() < mismatchDeadline
            ) {
                Thread.sleep(25)
            }
            assertTrue("host identity mismatch should be surfaced", client.error.value?.contains("公钥与配对二维码不一致") == true)

            // The mismatch path also closes the previous socket. Scanning a correct
            // QR afterwards must not be blocked by the stale closing flag.
            client.pair(payload.copy(token = "second-pair-token"))
            assertTrue("pair after host-key mismatch did not send a new pair.request", secondPairRequest.await(20, TimeUnit.SECONDS))
            assertEquals(2, requestCount.get())
        } finally {
            clientToDispose?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun disposeCancelsScheduledReconnectAndReleasesSocketResources() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val hello = CountDownLatch(1)
        val master = ByteArray(64) { (it + 1).toByte() }
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        var clientToDispose: WhaleClient? = null

        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            val type = runCatching { JSONObject(text).optString("type") }.getOrDefault("")
                            if (type == "hello") {
                                hello.countDown()
                                webSocket.close(1001, "simulate-network-loss")
                            }
                        }
                    },
                ),
            )
            startPinnedTlsServer(server, prefs)
            val client = WhaleClient(context, prefs, store)
            clientToDispose = client
            prefs.deviceId = "dispose-device"
            prefs.hostPublicKey = "pinned-test-host-key"
            prefs.saveMaster(master)

            client.connect()
            assertTrue("client hello was not received", hello.await(20, TimeUnit.SECONDS))
            // Let the close callback schedule its normal 2-second retry, then dispose.
            Thread.sleep(300)
            clientToDispose?.dispose()
            Thread.sleep(2_500)
            assertEquals("disposed client must not open another WebSocket", 1, server.requestCount)
        } finally {
            clientToDispose?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }


    @Test
    fun stickerMediaDownloadUsesTheSameQrPinnedHttpClient() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val payload = "signed-sticker-media".toByteArray(Charsets.UTF_8)
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        var client: WhaleClient? = null

        try {
            server.enqueue(MockResponse().setBody(okio.Buffer().write(payload)))
            startPinnedTlsServer(server, prefs)
            // The Host exposes its media service one port after the WSS listener.
            prefs.port = server.port - 1
            prefs.deviceId = "sticker-download-device"
            prefs.saveMaster(ByteArray(64) { (it + 7).toByte() })
            client = WhaleClient(context, prefs, store)

            val downloaded = client.downloadMediaBytes("sticker_media-1")
            assertArrayEquals(payload, downloaded)
            val request = server.takeRequest(10, TimeUnit.SECONDS)
            assertEquals("/media/sticker_media-1", request?.path)
            assertTrue(
                "sticker media download must carry the scoped media Bearer token",
                request?.getHeader("Authorization")?.startsWith("Bearer ") == true,
            )
        } finally {
            client?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun coilLoadsPinnedHostMediaThroughTheSharedImageLoader() {
        context.deleteDatabase("whalechat.db")
        val server = MockWebServer()
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        var client: WhaleClient? = null

        try {
            startPinnedTlsServer(server, prefs)
            // Media is served on the paired media port (WebSocket port + 1).
            // Bind the mock server to that exact port for this HTTP media request.
            prefs.port = server.port - 1
            client = WhaleClient(context, prefs, store)

            val bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
            val png = ByteArrayOutputStream().use { output ->
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)
                output.toByteArray()
            }
            bitmap.recycle()
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "image/png")
                    .setBody(Buffer().write(png)),
            )

            val result = kotlinx.coroutines.runBlocking {
                Coil.imageLoader(context).execute(
                    ImageRequest.Builder(context)
                        .data(server.url("/private-media").newBuilder().scheme("https").host(prefs.host).build().toString())
                        .build(),
                )
            }

            val failure = (result as? coil.request.ErrorResult)?.throwable?.stackTraceToString()
            assertTrue(
                "Coil must use the QR-pinned HTTPS client; result=$result; failure=$failure; requests=${server.requestCount}",
                result is SuccessResult,
            )
            assertEquals("/private-media", server.takeRequest(10, TimeUnit.SECONDS)?.path)
        } finally {
            client?.dispose()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
            context.deleteDatabase("whalechat.db")
        }
    }

    @Test
    fun mediaUploadAndDownloadUsePinnedHttpsAndRejectCorruptedContent() {
        val payload = ByteArray(96 * 1024) { index -> ((index * 31) % 251).toByte() }
        val mediaId = MessageDigest.getInstance("SHA-256")
            .digest(payload)
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        val corruptedPayload = payload.copyOf().also { it[it.lastIndex] = (it.last().toInt() xor 0x7f).toByte() }
        val master = ByteArray(64) { (it * 7 + 3).toByte() }
        val prefs = AppPrefs(context)
        prefs.clearPairing()
        val store = MessageStore(context)
        val server = MockWebServer()
        val target = java.io.File(context.cacheDir, "media_$mediaId")
        val temporary = java.io.File(context.cacheDir, "media_$mediaId.part")
        target.delete()
        temporary.delete()
        var client: WhaleClient? = null

        try {
            server.enqueue(MockResponse().setBody("""{"id":"$mediaId"}"""))
            server.enqueue(MockResponse().setBody(Buffer().write(corruptedPayload)))
            server.enqueue(MockResponse().setBody(Buffer().write(payload)))
            startPinnedTlsServer(server, prefs)
            prefs.port = server.port - 1
            prefs.deviceId = "media-transfer-device"
            prefs.hostPublicKey = "pinned-test-host-key"
            prefs.saveMaster(master)

            val whaleClient = WhaleClient(context, prefs, store)
            client = whaleClient
            val uploadedId = kotlinx.coroutines.runBlocking {
                whaleClient.upload(payload, "fixture.bin", "application/octet-stream")
            }
            assertEquals(mediaId, uploadedId)

            val uploadRequest = server.takeRequest(10, TimeUnit.SECONDS)
                ?: error("HTTPS media upload request was not received")
            assertTrue("media upload must use HTTPS", uploadRequest.requestUrl?.isHttps == true)
            assertEquals("/upload", uploadRequest.requestUrl?.encodedPath)
            assertEquals(
                "Bearer " + Base64.encode(Crypto.deriveMediaToken(master)),
                uploadRequest.getHeader("Authorization"),
            )
            assertArrayEquals(payload, uploadRequest.body.readByteArray())

            val corruptError = kotlinx.coroutines.runBlocking {
                runCatching { whaleClient.download(mediaId, "fixture.bin") }.exceptionOrNull()
            }
            assertTrue(
                "corrupt media response must fail the SHA-256 check: $corruptError",
                corruptError?.message.orEmpty().contains("媒体完整性校验失败"),
            )
            assertFalse("failed download must remove its temporary file", temporary.exists())
            assertFalse("failed download must not leave a cache entry", target.exists())

            val downloaded = kotlinx.coroutines.runBlocking {
                whaleClient.download(mediaId, "fixture.bin")
            }
            assertEquals(mediaId, MessageDigest.getInstance("SHA-256")
                .digest(downloaded.readBytes())
                .joinToString("") { "%02x".format(it.toInt() and 0xff) })
            assertArrayEquals(payload, downloaded.readBytes())

            val corruptRequest = server.takeRequest(10, TimeUnit.SECONDS)
                ?: error("first HTTPS media download request was not received")
            val validRequest = server.takeRequest(10, TimeUnit.SECONDS)
                ?: error("retry HTTPS media download request was not received")
            for (request in listOf(corruptRequest, validRequest)) {
                assertTrue("media download must use HTTPS", request.requestUrl?.isHttps == true)
                assertEquals("/media/$mediaId", request.requestUrl?.encodedPath)
                assertEquals(
                    "Bearer " + Base64.encode(Crypto.deriveMediaToken(master)),
                    request.getHeader("Authorization"),
                )
            }
        } finally {
            client?.dispose()
            target.delete()
            temporary.delete()
            store.close()
            runCatching { server.shutdown() }
            prefs.clearPairing()
        }
    }
}
