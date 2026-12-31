# 第二轮安全审计记录

> 审计基线：PR #7 的 Codex 分支；本文件记录本轮代码审查和 CI 证据。未列为已完成的项目仍是发布阻断项。

## 已完成并有代码/测试依据的控制

| 范围 | 当前控制 | 回归证据 |
| --- | --- | --- |
| API Token | 使用恒定时间比较；拒绝缺失、重复、错误长度和错误值；普通 REST 路由不接受 URL query token | `apps/host-node/test/v14-api.test.ts` |
| SSE Token | 仅 `/events` 与 `/plugin/events` 的 GET 支持 EventSource query token；其他 API 路由仍要求 header | `apps/host-node/src/api-server.ts` 与 API Token 测试 |
| 媒体凭据 | 媒体凭据与 WebSocket 长期共享秘密使用不同 HKDF info 派生 | `docs/security/session-key-rotation.md` |
| 媒体内容 | 上传时按文件签名识别 MIME；下载时从磁盘重新识别；只允许已验证的栅格图像 inline；其余附件下载 | `apps/host-node/test/media-server.test.ts`、`v14-api.test.ts` |
| 媒体路径与响应头 | 媒体 ID 限定为小写 SHA-256；文件名清理路径分隔符和控制字符；响应增加 nosniff、CSP、no-store | 同上 |
| 设备撤销 | 删除设备后立即刷新有效媒体 token；关闭该设备对应 WebSocket；Bearer 和 query 两种媒体凭据均需立即失效 | `apps/host-node/test/host.test.ts` 中“解除配对后立即撤销该设备的媒体 Bearer token” |
| SSRF | IPv6 IETF special-purpose `2001::/23` 范围加入拦截 | `apps/host-node/test/link-preview.test.ts` |
| 异常泄漏 | 媒体服务内部异常不再将原始异常字符串返回客户端 | `apps/host-node/src/media-server.ts` |
| 依赖下载来源 | 锁文件的 280 个 npmmirror tarball URL 已统一替换为官方 `registry.npmjs.org`；integrity 字段保持不变 | `package-lock.json` |
| WebSocket 依赖 | 将 `ws` 更新到 8.23.4，保留现有 `^8.18.0` 兼容范围 | `package-lock.json`；依赖安装与 audit 已通过 |
| 测试工具链 | 三个 workspace 的 Vitest 统一升级至 4.1.12；Vite 升级至 6.4.6；esbuild 升级至 0.25.12；锁文件解析到 Electron 45.8.3 | `package.json`、`package-lock.json`；npm ci 与 npm audit 已通过 |

## 最新验收补充（2026-12-31）

- CI Run [52975042288](https://github.com/Alvin070911/Whale-Chat/actions/runs/52975042288)：verify 与 android 两个 job 均成功。
- `npm audit --registry=https://registry.npmjs.org/ --audit-level=high` 输出 `found 0 vulnerabilities`；当前锁文件依赖审计已清零（以该 run 对应提交为准）。
- Android API 35 / Android 15 Emulator：full-suite 10 项、force-stop seed 1 项、force-stop verify 1 项，合计 12 项 instrumentation，failures=0、errors=0、skipped=0。
- 同一 Android job 成功完成 `testDebugUnitTest`、`assembleDebug` 与 `assembleRelease`；force-stop 阶段由 adb 实际停止应用，确认原进程消失后从 Launcher 启动并验证持久化状态恢复。
- 以上是模拟器和 CI 证据，不代表真实厂商手机、Doze、电池限制或实际 LAN 网络切换已验收。
- 后续提交新增 API 错误信息脱敏：导入失败不再返回解析器原始异常；日志读取失败不再返回底层错误字符串；日历接口未分类的 500 错误统一返回通用错误。新增 malformed import 回归测试；该提交仍需自身 CI 验证。

## CI 证据

依赖修复验证运行：[`52974703890`](https://github.com/Alvin070911/Whale-Chat/actions/runs/52974703890)。

- 使用 Node 22 + npm 11 重新解析锁文件；`npm ci --ignore-scripts --no-audit --no-fund` 成功。
- `npm audit --registry=https://registry.npmjs.org/ --audit-level=high` 输出 **found 0 vulnerabilities**。
- 已将生成的 `package-lock.json` 提交至 `Codex`，提交：`d2d025b`（`security(deps): refresh audited dependency lockfile`）。
- 该运行验证的是依赖安装和安全审计，不等同于完整 Node/桌面/Android 功能 CI；后续完整 CI 必须针对最新提交再次通过。
- 历史 Android API 35 Emulator instrumentation 曾通过 12 项测试，但本轮依赖升级后的 Android unit/build/instrumentation 仍需最新 CI 结果确认；真实物理设备验收仍需本地执行。

## 未解决的发布阻断项

### P0：依赖安全

最新锁文件的 npm audit 已报告 **0 vulnerabilities**。Vitest / Vite / esbuild 已升级到修复版本；Electron 45.8.3 与 ws 8.23.4 已进入锁文件。仍须以最新完整 CI 验证构建、测试与运行时兼容性。不得降低 audit 阈值或忽略失败。

### P0：媒体 HTTP 明文传输

媒体服务仍监听 LAN 地址并使用 HTTP。媒体凭据已与 WebSocket 长期共享秘密隔离，但抓取到有效媒体 Bearer Token 的攻击者仍可能在其有效期间访问媒体 API，媒体内容也可能被网络观察者读取。Android 主 Manifest 仍声明 `usesCleartextTraffic="true"`，不能在 TLS 方案完成前简单关闭，否则会破坏当前 LAN 连接。

下一步必须设计并验收 TLS 证书信任/固定、证书轮换和桌面端兼容，或设计短时、请求绑定、防重放的媒体授权；不能仅把 URL 的 http 改成 https。

### P1：设备密钥存储与真实设备网络

- 需要继续确认 Android 长期设备私钥、会话密钥及媒体 token 在设备存储中的保护边界（包括 Android Keystore 的使用、备份/导出和日志泄漏）。
- API 35 Emulator 的 instrumentation 不能替代真实 Android 设备、厂商后台限制、Doze、电池优化和 Wi-Fi/移动网络切换测试。
- 设备撤销后的 WebSocket 关闭和媒体凭据撤销已有 Host 集成测试，但仍需完整 Android 端到端验收。

## 结论

API/媒体鉴权、媒体内容类型和路径安全、设备撤销、SSRF IPv6、异常信息泄漏及依赖漏洞修复已完成代码级处理；最新依赖锁文件的安装与 npm audit 已通过（0 vulnerabilities）。**本审计仍未达到发布验收 100%**：媒体 HTTP 明文传输/TLS、Android Keystore 全链路审计、真实物理设备网络与后台恢复验收，以及最新完整 CI 仍是未关闭项目。
