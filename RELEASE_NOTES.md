# 鲸聊 WhaleChat v2.0.0 · 传输安全、同步恢复与发布链加固

> 本版本使用新的安全握手，属于不兼容的主版本升级。Windows 主机与 Android 必须升级到 v2.0.0 后才能互相连接；旧版客户端不能连接新版主机。两端升级后，Android 必须重新扫描主机二维码并重新配对。
>
> 这是新版本候选说明。v1.4.0 已发布且 tag 已存在；v2.0.0 必须使用新的 `v2.0.0` tag，不得移动或覆盖历史 tag。

## 平台与版本

- 桌面 / 主机 / 安装包 **2.0.0**；Android **2.0.0**（versionCode **13**）。
- Android 安装包名称：`whalechat-kotlin-2.0.0.apk`（versionName 2.0.0 / versionCode 13）。
- DSH 插件协议仍使用现有 0.4.0 接口；主机与 Android 安全握手字段已更新。
- **Windows 安装包签名状态：** 本次发布未配置 Windows 代码签名证书，`WhaleChatSetup-2.0.0.exe` 为未签名安装包；`latest.json` 含 `"unsigned": true`、不含 `signerThumbprint`。首次下载/安装会看到 Windows SmartScreen“未知发布者”提示；Android APK 仍使用正式签名。

## 本次分支合并更新说明

`release/v2.0.0` 合并到 `main`，在原 PR #7 的安全与同步升级基础上追加以下更新：

1. **Android 17 本地网络权限**：Manifest 声明并运行时申请 `ACCESS_LOCAL_NETWORK`，修复 Android 17 上 App 无法连接电脑、但手机浏览器可以访问主机端口的问题。
2. **未配对可直接进入主界面**：启动不再强制停留在配对/连接页；主界面顶部提供“未连接电脑 · 扫码配对”入口，配对页可返回主菜单。
3. **亮色/深色跟随系统**：Windows 与 Android 新增“跟随系统（默认）/ 浅色 / 深色”，系统主题变化时实时切换；旧的浅色/深色手动设置迁移为跟随系统。
4. **版本与构建**：桌面 / 主机 / 安装包 `2.0.0`；Android `2.0.0`（`versionCode 13`），并同步发布说明、版本守卫与测试。

**合并后升级要求：** Windows 与 Android 必须同时升级到 v2.0.0 并重新扫码配对；Android 17 首次启动需允许「本地网络」权限。

## 重要安全与数据修复

- WebSocket 使用 TLS 与证书指纹固定；媒体 API 使用 HTTPS，Android 图片、贴纸等下载统一走固定证书的客户端。
- 每次连接使用新的随机通道密钥；客户端随机数与 HMAC 持有证明绑定设备身份；媒体 Bearer 凭据与 WebSocket 长期共享秘密分离。
- 解除配对、主机身份不匹配或密钥失效后，可以重新扫码配对；旧 Android 明文身份材料会在客户端启动时迁移/清理。
- 全量同步不再无条件先清空手机消息；主机备份回滚检测会比较同步游标处的消息 ID，降低静默分叉风险。主机恢复后，手机本地历史会保留并与主机快照合并。
- 手机不能直接删除 AI 会话；桌面删除 AI 会话时，消息会逐条登记永久删除记录，避免离线设备重新同步后复活。
- DeepSeek 自定义接口必须使用 HTTPS；生产请求会校验 DNS 的全部解析结果并固定到已验证地址，拒绝私网/本机目标。已保存密钥通过独立绑定记录关联到接口地址，不能被调用方带到另一个未经明确输入密钥的地址；旧版自定义接口密钥升级后需要重新录入一次。
- 自动更新只接受官方 GitHub Release 清单；安装包 SHA-256 必须匹配，Windows Authenticode 状态与发布者证书指纹必须匹配当前应用内置的信任指纹。
- PR CI 不再上传未签名 Windows 安装器或 Debug 签名 APK，避免与正式发布资产混淆。

## 界面与体验

- 界面主题支持「跟随系统 / 浅色 / 深色」；默认跟随系统，Windows 与 Android 会随系统浅色/深色切换实时更新，也可手动固定浅色或深色。升级后旧的浅色/深色手动值会改为跟随系统，可重新手动选择。
- Android 未配对时启动直接进入主界面（本地缓存仍可查看），顶部显示“未连接电脑 · 扫码配对”入口；配对页可返回主菜单，不再强制停留在连接页。
- Windows 日历页随窗口宽度自适应：窄窗口单列铺满可用宽度，宽窗口自动把「当天安排」和「这一天日记」并排显示，不再固定在 820px 内导致右侧留空。

## 升级步骤

1. 先正常退出鲸聊，并按完整数据目录备份说明备份主机数据。
2. 更新 Windows 主机到 v2.0.0。
3. Android 更新到正式签名的 v2.0.0 APK。
4. 打开两端，使用 Windows 主机显示的新二维码重新配对。
5. 确认聊天记录、媒体与连接状态正常后再继续日常使用。

**重要：** 不要只升级其中一端。旧版 Android 与新版 Host 不兼容；新版 Android 与旧版 Host 也不兼容。重新配对是新握手的要求，不代表聊天历史应该被清空。

**Android 17：** 系统会要求授予「本地网络」权限，必须允许；否则手机能打开电脑的 HTTPS 页面，但 App 的局域网连接会被系统拦截并显示超时。误点拒绝时可到「系统设置 → 应用 → 鲸聊 → 权限」中重新允许。

## 发布验证状态

- Windows 安装包签名：配置 `WINDOWS_SIGNING_CERT_BASE64` 与 `WINDOWS_SIGNING_CERT_PASSWORD` 时 Release workflow 自动签名并验证 Authenticode；当前仓库未配置这两个 Windows secrets，因此 **v2.0.0 的 Windows 安装包为未签名包**（`latest.json` 标记 `"unsigned": true`、不包含 `signerThumbprint`）。首次下载/安装会出现 Windows SmartScreen“未知发布者”提示。
- Android 正式签名仍强制由仓库 secrets 提供；缺少或证书不匹配时 Release workflow 会失败。
- 未签名 Windows 构建的自动更新仍要求官方 GitHub Release 源并校验 SHA-256；如果后续清单提供发布者指纹，会校验安装包 Authenticode 并迁移到签名版本。有签名的正式构建则强制要求发布者指纹匹配与 Authenticode。
- 本说明不会把 PR CI 通过等同于正式签名 Release 已验收。Windows 签名状态以 Release 说明和 `latest.json` 为准；正式签名 Windows 发布仍需配置受信任的代码签名证书并重新构建。

## 许可

本项目原创部分采用 **Apache License 2.0**，见 [LICENSE](LICENSE)。
