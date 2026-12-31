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
| WebSocket 依赖 | 将 `ws` 从 8.23.0 更新到修复版 8.23.4，保留现有 `^8.18.0` 兼容范围 | `package-lock.json`；CI 安装/测试待验 |

## CI 证据

最新审计基线运行：[`52972570607`](https://github.com/Alvin070911/Whale-Chat/actions/runs/52972570607)。

- Verify：协议构建、Host TypeScript 构建、工作区测试、DSH 插件测试、桌面 UI 构建、CSS 检查全部通过。
- 上次完整审计 run `52972570607` 的 Verify 最后一步 `npm audit --audit-level=high` 失败：9 项漏洞（3 Critical、3 High、3 Moderate）。
- 随后已将 `ws` 更新到 8.23.4，并移除桌面 workspace 对易受影响 Electron 33 的重复依赖，改用根 workspace 已声明的 Electron 45.3.2；这两项尚未获得新的 npm audit 结果确认。
- Android：单元测试与 Debug 构建通过；API 35 Emulator instrumentation 当时仍在运行，必须以最终 job 结果和测试报告为准。
- 本轮更换锁文件 registry 后会触发新 CI；旧 run 不代表新锁文件已通过安装验证。

## 未解决的发布阻断项

### P0：依赖安全

当前 npm audit 报告中的主要依赖链：

- `tinypool`：Critical；通过 Vitest 测试工具链引入。
- `electron` 33.4.11 与 `extract-zip` 2.0.1：旧锁文件中的 High 风险来源；已移除 workspace 内 Electron 33 和对应 extract-zip 锁节点，改由根 Electron 45.3.2 提供运行/打包命令，等待 CI 确认安装树与审计结果。
- `ws`：旧版本 8.23.0 存在 High advisories；已更新至 8.23.4（上游修复版），等待 CI 确认。
- `vite` / `esbuild` / `@vitest/mocker`：Moderate，涉及构建和测试工具链。

不能执行 `npm audit fix --force` 后直接视为修复：当前 npm 建议会跨越 Vitest、Electron 等主版本。必须逐项升级、更新 lockfile，再执行完整测试和桌面打包；audit 必须保持阻断，不得降低阈值或忽略失败。

### P0：媒体 HTTP 明文传输

媒体服务仍监听 LAN 地址并使用 HTTP。媒体凭据已与 WebSocket 长期共享秘密隔离，但抓取到有效媒体 Bearer Token 的攻击者仍可能在其有效期间访问媒体 API，媒体内容也可能被网络观察者读取。Android 主 Manifest 仍声明 `usesCleartextTraffic="true"`，不能在 TLS 方案完成前简单关闭，否则会破坏当前 LAN 连接。

下一步必须设计并验收 TLS 证书信任/固定、证书轮换和桌面端兼容，或设计短时、请求绑定、防重放的媒体授权；不能仅把 URL 的 http 改成 https。

### P1：设备密钥存储与真实设备网络

- 需要继续确认 Android 长期设备私钥、会话密钥及媒体 token 在设备存储中的保护边界（包括 Android Keystore 的使用、备份/导出和日志泄漏）。
- API 35 Emulator 的 instrumentation 不能替代真实 Android 设备、厂商后台限制、Doze、电池优化和 Wi-Fi/移动网络切换测试。
- 设备撤销后的 WebSocket 关闭和媒体凭据撤销已有 Host 集成测试，但仍需完整 Android 端到端验收。

## 结论

本轮已完成 API/媒体鉴权、媒体内容类型和路径安全、设备撤销、SSRF IPv6 与异常信息泄漏等代码级工作，并加强依赖下载来源；另已更新 ws 和移除易受影响的 Electron 33 重复依赖。**本审计尚未通过发布门禁**：依赖修复必须由最新 npm audit 确认，Vitest/Vite 工具链漏洞与媒体 HTTP 明文传输仍未解决；Android instrumentation 以最新 CI 结果为准。
