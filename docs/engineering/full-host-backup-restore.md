# WhaleChat 完整主机数据备份与恢复

本文定义可在另一台 Windows、macOS 或 Linux 主机上恢复鲸聊主机数据的操作边界。它补充而不替代 docs/engineering/permanent-deletion-ledger-compaction.md 中的同步恢复规则。

## 重要区别：数据库快照不是完整备份

Host 启动时生成的 backups/whalechat-*.db 是 SQLite 数据库快照，包含事务一致的数据库/WAL 状态，但它**不包含** media/ 目录、设备身份私钥、TLS 证书/私钥、本地 API token 或独立保存的 DeepSeek 密钥。仅恢复该 .db 文件不能视作完整主机恢复，也不能保证媒体文件或设备证书固定关系继续有效。

完整恢复必须保留同一主机数据目录中的数据库和配套文件。

## 数据目录位置

默认路径：

- Windows：%APPDATA%\WhaleChat
- macOS：~/Library/Application Support/WhaleChat
- Linux：$XDG_DATA_HOME/WhaleChat；未设置时为 ~/.local/share/WhaleChat

设置了 WHALE_DATA_DIR 时，实际数据目录以该环境变量为准。

## 备份步骤

1. 在桌面客户端退出鲸聊，并确认 Whale Host 进程已停止。不要在数据库仍打开、媒体仍写入时直接复制目录。
2. 将**整个** WhaleChat 数据目录复制到另一块磁盘或受控备份位置。保留完整目录结构和文件名，不要只挑选 .db 文件。
3. 确认备份至少包含：
   - whalechat.db：当前主数据库；
   - media/：全部内容寻址媒体文件；
   - identity.key：主机配对身份；
   - host-tls.key.pem 和 host-tls.cert.pem：必须作为一对保留；
   - api-token：本地 API 凭据；
   - translation-deepseek.key（如使用）：独立 DeepSeek 凭据；
   - translation-deepseek.key.binding（如使用）：DeepSeek 密钥摘要与授权接口地址的绑定记录；自定义接口恢复时应与密钥文件一起保留，否则 Host 会安全地要求重新输入 API 密钥；
   - settings.json、theme.json（如存在）。
4. 将备份存储在只有可信管理员/当前用户可访问的位置。该目录含有可恢复配对身份的私钥和 API 凭据，不能上传到公开仓库或共享给不可信用户。

## 在第二台主机恢复

1. 在目标主机停止鲸聊并退出 Host 进程。
2. 将目标主机当前数据目录另行备份，再用完整源数据目录替换目标目录。不要把源数据仅复制到一个仍含旧 whalechat.db 或旧 media/ 的目录里进行混合恢复。
3. 启动鲸聊。Host 会执行数据库完整性检查，并读取原有媒体、配对身份、TLS 身份与 API Token。
4. 检查 /health 的数据库完整性状态，确认会话、媒体引用、设备列表和媒体文件可读。
5. 通过配对二维码确认 TLS 指纹与原主机相同；再用原有 Android 设备验证固定证书连接。

## TLS 身份丢失或主动轮换

- host-tls.key.pem 与 host-tls.cert.pem 必须同时恢复。只丢失其中一个时 Host 应失败关闭，不得自动生成另一个来冒充旧身份。
- 若明确决定轮换证书，先停止 Host，再删除**两者**并重新启动以生成新身份。新证书指纹不同，所有已固定旧指纹的手机都必须重新配对。
- 恢复原证书私钥时，原设备配对关系可按原指纹继续；恢复新证书时，不得宣称旧配对仍然有效。
- identity.key 与 TLS 身份作用不同：前者是配对身份密钥，后者是网络传输证书。应一并恢复，不能只恢复其中一项。

## 自动化回归覆盖

Host Node 集成测试将完整数据目录复制到全新的目标目录，并验证：

- SQLite 消息/删除账本状态与配对设备记录；
- 媒体元数据、照片引用和实际内容寻址文件；
- 原 API Token、主机公钥和 TLS 证书指纹；
- 显式删除成对 TLS 文件后会生成不同指纹，而业务数据库、媒体和 API Token 保留。

这项测试是 CI 文件系统级恢复演练，不等同于真正的第二台物理主机、不同磁盘/文件系统或正式 Windows 安装器迁移验收。该实体环境验收仍需执行并记录结果。

## 备份后清理

不要把 backups/*.db 当作完整系统备份。删除或轮换备份时，先确认仍有一份可读取的完整数据目录副本；所有备份副本都应按与原数据目录相同的访问控制要求保护。
