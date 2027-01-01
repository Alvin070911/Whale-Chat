# 鲸聊 WhaleChat v1.5.0 · 传输安全、同步恢复与发布链加固

> 本版本使用新的安全握手。Windows 主机与 Android 必须升级到 v1.5.0 后才能互相连接；旧版客户端不能连接新版主机。两端升级后，Android 必须重新扫描主机二维码并重新配对。
>
> 这是新版本候选说明。v1.4.0 已发布且 tag 已存在；v1.5.0 必须使用新的 `v1.5.0` tag，不得移动或覆盖历史 tag。

## 平台与版本

- 桌面 / 主机 / 安装包 **1.5.0**；Android **1.5.0**（versionCode **10**）。
- Android 安装包名称：`whalechat-kotlin-1.5.0.apk`（versionName 1.5.0 / versionCode 10）。
- DSH 插件协议仍使用现有 0.4.0 接口；主机与 Android 安全握手字段已更新。

## 重要安全与数据修复

- WebSocket 使用 TLS 与证书指纹固定；媒体 API 使用 HTTPS，Android 图片、贴纸等下载统一走固定证书的客户端。
- 每次连接使用新的随机通道密钥；客户端随机数与 HMAC 持有证明绑定设备身份；媒体 Bearer 凭据与 WebSocket 长期共享秘密分离。
- 解除配对、主机身份不匹配或密钥失效后，可以重新扫码配对；旧 Android 明文身份材料会在客户端启动时迁移/清理。
- 全量同步不再无条件先清空手机消息；主机备份回滚检测会比较同步游标处的消息 ID，降低静默分叉风险。主机恢复后，手机本地历史会保留并与主机快照合并。
- 手机不能直接删除 AI 会话；桌面删除 AI 会话时，消息会逐条登记永久删除记录，避免离线设备重新同步后复活。
- DeepSeek 自定义接口必须使用 HTTPS；生产请求会校验 DNS 的全部解析结果并固定到已验证地址，拒绝私网/本机目标。已保存密钥通过独立绑定记录关联到接口地址，不能被调用方带到另一个未经明确输入密钥的地址；旧版自定义接口密钥升级后需要重新录入一次。
- 自动更新只接受官方 GitHub Release 清单；安装包 SHA-256 必须匹配，Windows Authenticode 状态与发布者证书指纹必须匹配当前应用内置的信任指纹。
- PR CI 不再上传未签名 Windows 安装器或 Debug 签名 APK，避免与正式发布资产混淆。

## 升级步骤

1. 先正常退出鲸聊，并按完整数据目录备份说明备份主机数据。
2. 更新 Windows 主机到 v1.5.0。
3. Android 更新到正式签名的 v1.5.0 APK。
4. 打开两端，使用 Windows 主机显示的新二维码重新配对。
5. 确认聊天记录、媒体与连接状态正常后再继续日常使用。

**重要：** 不要只升级其中一端。旧版 Android 与新版 Host 不兼容；新版 Android 与旧版 Host 也不兼容。重新配对是新握手的要求，不代表聊天历史应该被清空。

## 发布验证状态

- 正式 Windows PFX 与 Android keystore 必须由 Release workflow secrets 提供；缺少密钥或证书校验失败时，Release workflow 会 fail closed。
- 本说明不会把 PR CI 通过等同于正式签名 Release 已验收。正式发布状态以新 tag 对应的 Release workflow、签名资产和干净设备升级验收为准。

## 许可

本项目原创部分采用 **Apache License 2.0**，见 [LICENSE](LICENSE)。
