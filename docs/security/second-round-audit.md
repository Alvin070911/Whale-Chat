# 第二轮安全审计记录

> 审计基线：PR #7 的 Codex 分支。记录代码级控制、最新完整 CI 证据和仍未关闭的发布阻断项。没有测试证据的事项不标记为完成。

## 已完成并有代码/测试依据的控制

| 范围 | 当前控制 | 回归证据 |
| --- | --- | --- |
| API Token | 恒定时间比较；拒绝缺失、重复、错误长度和错误值；普通 REST 路由不接受 URL query token | `apps/host-node/test/v14-api.test.ts` |
| SSE Token | 仅 `/events` 与 `/plugin/events` 的 GET 支持 EventSource query token | `apps/host-node/src/api-server.ts` 与 API Token 测试 |
| 媒体凭据 | 媒体凭据与 WebSocket 长期共享秘密使用不同 HKDF info 派生 | `docs/security/session-key-rotation.md` |
| 媒体内容 | 上传时按文件签名识别 MIME；下载时从磁盘重新识别；只允许已验证的栅格图像 inline，其余附件下载 | `apps/host-node/test/media-server.test.ts`、`v14-api.test.ts` |
| 媒体路径与响应头 | 媒体 ID 限定为小写 SHA-256；文件名清理路径分隔符和控制字符；响应增加 nosniff、CSP、no-store | 同上 |
| 媒体 query 凭据 | 仅允许 GET `/media/:sha256` 使用 query token；上传、贴纸列表和控制端点拒绝 query token | `apps/host-node/test/host.test.ts` 中媒体撤销测试 |
| 设备撤销 | 删除设备后立即刷新有效媒体 token；Bearer 与 query 两种媒体凭据均立即失效；关闭对应 WebSocket | `apps/host-node/test/host.test.ts` |
| SSRF | IPv6 IETF special-purpose `2001::/23` 范围加入拦截 | `apps/host-node/test/link-preview.test.ts` |
| 异常泄漏 | 媒体、API 错误响应不返回内部异常细节 | Host/API 测试 |
| 依赖下载来源 | 锁文件 tarball URL 统一使用官方 `registry.npmjs.org`；integrity 保持 | `package-lock.json` |
| 依赖漏洞 | Vitest 4.1.12、Vite 6.4.6、esbuild 0.25.12、ws 8.23.4；Electron 45.8.3 | 最新 CI 的 npm audit |
| Android 密钥存储 | X25519 身份私钥与 64-byte session key 使用 AES-256-GCM 加密；包装密钥由 Android Keystore 持有；迁移旧明文数据 | `AppPrefs.kt`、`AppPrefsKeyMaterialInstrumentedTest.kt`、`AppPrefsRecoveryTest.kt` |

## 最新完整 CI 验收（2026-12-31）

- 最新完整 CI 所覆盖的代码提交：`a5e9187cd2520f28a38fb7e2f41e4ce359b2f5444217112ce4036186a061d5df`；之后的提交仅更新本审计文档。
- CI Run [52977508180](https://github.com/Alvin070911/Whale-Chat/actions/runs/52977508180)：`android` 与 `verify` 两个 job 均为 success。
- Verify Job：npm ci、协议构建、Host 构建、Node 工作区测试、DSH 插件测试、桌面 UI 构建、CSS 检查和 npm audit 全部通过；audit 输出 `found 0 vulnerabilities`。
- Android Job：Android unit tests / Debug 构建和 Emulator instrumentation 均通过；instrumentation diagnostics artifact 已上传。
- Android 设备是 CI Android Emulator，不是用户的真实物理手机。该结果不证明不同 OEM 的 Doze、电池限制、Wi-Fi/蜂窝切换和真实 LAN 网络行为已验收。

## 未解决的发布阻断项

### P0：媒体 HTTP 明文传输（未修复）

- `MediaHttpServer` 仍使用 `node:http` 并绑定 `0.0.0.0`。
- Android 媒体 API 与媒体播放 URL 仍使用 HTTP；主 Manifest 仍允许 cleartext。
- 设备媒体 Bearer token 可被同一网络上的观察者捕获并重放；媒体内容也可能被读取或篡改。
- 视频播放仍需在 URL query 中携带长期媒体 token；当前已将 query 授权限制为单个媒体 GET，并验证设备撤销，但这不消除 URL 日志、历史记录和网络窃听风险。

不能在没有完整协议的情况下单独将 URL 改成 HTTPS 或关闭 cleartext。安全上线需要同时完成：
1. 主机证书生成/持久化、权限、有效期、续期、轮换和恢复。
2. 配对阶段安全传递证书公钥指纹（须防止配对信息被篡改），Android 与桌面端验证固定公钥/证书。
3. 所有媒体 API、上传、下载、视频播放迁移到 TLS；拒绝降级到 HTTP。
4. 将长期 query token 替换为短时、媒体 ID/方法绑定、带过期时间和防重放策略的播放凭据，或改造播放器使用 Authorization header。
5. 增加 TLS 正常信任、错误证书、证书轮换、过期、降级、媒体授权和撤销集成测试。
6. 完成 Android 与桌面端端到端兼容验证后，才移除宽泛 cleartext allowance。

### P1：真实设备验收（需要用户设备）

- 当前 Keystore 方案没有强制生物识别/设备凭据认证，也没有证明每台设备均为硬件-backed KeyStore。
- 需要在真实 Android 设备上验证密钥迁移、系统密钥失效、恢复/重新配对、备份边界。
- 需要真实设备测试 Doze、厂商后台限制、Wi-Fi/移动网络切换和长时间离线恢复。
- 云端 Emulator 无法替代这些物理设备验证。

## 结论

依赖漏洞、Node/桌面构建与测试、Android CI 单元/构建/模拟器 instrumentation 已有最新完整成功证据。API/媒体鉴权、媒体内容与路径安全、设备撤销、SSRF、异常信息保护及 Android Keystore 加密也已落实代码与回归测试。

**本审计不能标记为 100% 或安全发布通过。** 媒体 HTTP 明文传输是仍未关闭的 P0；真实物理设备验收也无法由云端 CI 代替。PR #7 保持 Open，所有修改仅进入 Codex，合并由仓库所有者手动执行。


## 2027-01-01 当前状态覆盖说明

本文上方有关“媒体 HTTP 明文传输”的段落是历史审计快照，已被后续实现覆盖，不能作为当前分支状态。当前 Codex 的 MediaHttpServer 使用 HTTPS、Host 使用 WSS，Android LAN URL 使用 HTTPS/WSS，且 Android cleartext 已关闭；配对指纹固定与客户端验证已经实现。桌面 Local API 仍为仅绑定 127.0.0.1 的 HTTP，这是独立 loopback 边界。

本轮新增媒体总目录配额（默认 10 GiB，可由 WHALE_MEDIA_MAX_BYTES 配置）及 507 超额响应，另有串行化写入和覆盖孤儿/临时文件的磁盘占用计算。Android Gradle CI 增加最多三次重试，但不会跳过任何测试。

仍未关闭：物理 Android 设备与真实 Wi-Fi/Doze 验收、使用正式代码签名证书的 Windows/Android Release 实际签名验证、异机全量备份恢复演练、诊断/崩溃/导出数据脱敏审查、媒体压力与磁盘耗尽测试，以及删除账本安全压缩协议。当前 Release 工作流已改为缺少签名 Secrets 时失败关闭，并在正式构建时验证签名；但在仓库所有者配置签名 Secrets 且成功执行 Release 前，不能把正式签名验收标记为完成。永久删除 ID 账本不得按时间清理。
