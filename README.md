<div align="center">
  <img src="apps/desktop-ui/assets/icon-256.png" width="112" alt="鲸聊" />

  <h1>鲸聊 WhaleChat</h1>

  <p><strong>一间只属于你们的加密聊天室。</strong><br />
  电脑是主机，手机是客户端；消息端到端加密；当前同一网络内直连，后续将支持服务器公网通讯。<br />
  屋里还住着一条叫「大肥鱼」的 AI 鲸鱼：会聊天、会写日记，也会帮你记日程和提醒。</p>

  <p>
    <img src="https://img.shields.io/badge/release-v1.4.0-fb7299" alt="latest preserved release: v1.4.0" />
    <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64%20%C2%B7%20Android%2010%2B-3d7dff" alt="platform" />
    <img src="https://img.shields.io/badge/tests-449%20unit%20%2B%2057%20smoke-37b24d" alt="tests" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="license: Apache 2.0" /></a>
    <img src="https://img.shields.io/badge/connection-direct%20%2B%20relay%20(planned)-3d7dff" alt="connection: direct + relay (planned)" />
  </p>

  <p>
    <a href="https://github.com/Alvin070911/Whale-Chat">GitHub 仓库</a> ·
    <a href="https://github.com/Alvin070911/Whale-Chat/releases">下载</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#常见问题">常见问题</a> ·
    <a href="#文档">文档</a> ·
    <a href="CHANGELOG.md">更新记录</a>
  </p>
</div>

---

## 它是什么

鲸聊想做的，是**让信任的人安全地说话**：把主机放在你自己的电脑上，聊天记录由自己掌握。

- 电脑（Windows）当主机，手机（Android）当客户端，扫码配对后即可加密聊天
- **连接方式**：当前版本支持同一网络内的设备直接连接；后续将加入 **服务器公网通讯**，让不同网络下的设备也能通过服务器安全互通
- 消息用 **X25519 → HKDF-SHA256 → AES-256-GCM** 端到端加密；后续公网中转只负责转发密文
- 没有账号、没有遥测；聊天记录就是电脑上的一个 SQLite 文件
- 主机跑在你自己电脑上，所以 **AI 也能住进来**：DSH（DeepSeek Harness）插件让大肥鱼收发消息、发表情、说话、唱歌、写日记，也会帮你记日程、任务和提醒

本仓库地址：**<https://github.com/Alvin070911/Whale-Chat>**。

## 能做什么

### 聊天

| 能力 | 说明 |
|---|---|
| 消息类型 | 文字 / 语音 / 图片 / 视频 / 文件 / 表情包；拖进窗口、粘贴、多选 |
| 端到端加密 | 每条消息独立 nonce；未配对设备连不上 |
| 扫码配对 / 多设备 | 一次性 token + 二维码；一台电脑可配多台手机，各自密钥、互不挤占 |
| 回执与状态 | 已送达 / 已读、正在输入、未读角标、置顶、免打扰 |
| 消息操作 | 引用回复、编辑、多选删除（确认 + 10 秒撤销）、搜索命中高亮并跳转 |
| 导出 / 导入 | JSON（可迁移）、TXT、Markdown、长图 PNG；导入自动跳过已有消息 |
| 大文件体验 | 视频压缩二选一、图片缩略图、窗口化渲染、存储占用统计与孤儿媒体清理 |

### AI · 大肥鱼

跑在电脑上的 **DSH 插件**里，不是调云端 API。每个 AI 会话都可以有自己的人设、拟人参数和音色。

> 插件只在鲸聊客户端开着时工作：鲸聊关了就休眠（不主动开口、不写日记、不查音色、不做到点 AI 提醒/早报），只低频等重连，不会在后台偷偷调模型。

| 能力 | 说明 |
|---|---|
| 新建 AI 对话 | 名字、关系蓝牌、对方使用语言、自动翻译、对方头像上传、人格卡（上传 `.md` / 下载新参考 / 人格选择题 / 手写）；旧短人设兼容保留。详见 [docs/人格与对话设置.md](docs/人格与对话设置.md) |
| 人格卡与人格选择题 | 原始 Markdown 人格卡；简易 6 题 / 具体 12 题生成人格卡；本对话人格完整替换全局、只影响该会话；改人格后下一句重建 DSH 会话、聊天记录保留 |
| 行为层 | 走神不回 5%、观望 8~25 秒、手滑打错字 3%、发完撤回 2%、主动开口每天 ≤2 次，全部可调 |
| 表情包 / 画图 / 语音 | 写 `[表情:名字]` 发表情包；画图插件负责画图；[dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 合成语音 |
| 会发文件、汇报进度 | 大肥鱼用 DSH 的 `present` 交附件，插件自动发成文件消息（单文件 ≤ 200MB，一轮最多 5 个）；输入框上方显示正在想 / 配音 / 画图 / 发文件等状态 |
| 链接卡片与直链 | 聊天里的网址自动变微信风卡片（B站、GitHub、网易云、YouTube、X 等），文件/图片/视频直链下载成原生消息；默认开，可关。详见 [docs/链接卡片.md](docs/链接卡片.md) |
| 对话翻译 | 非中文 AI 对话：AI 外语消息显示中文；我的消息「中文→对方语言、外语→中文」，译文只给自己看、原文照发；翻译来源可选「插件桥接 DSH」或「DeepSeek API 密钥」；自动/手动。详见 [docs/对话翻译.md](docs/对话翻译.md) |
| 日历与提醒 | 聊天里创建/查询日程、任务、提醒；到点提醒 + 每天早报；知道节日 / 节气并送祝福；Android 本地闹钟。详见 [docs/日历.md](docs/日历.md) |
| 可以不回 | 输出 `[Skip]` 这一轮一条都不发，不硬接话 |

### 日历 · 任务 · 提醒

- 「日历」页汇总日程、任务、提醒与日记；月历格显示节日/节气与休/班角标
- 三类条目：日程、任务、提醒；支持新建/编辑/删除/标完成、重复、提前提醒、稍后提醒、错过补看
- 到点应用内弹窗 + Windows 静音系统通知；普通消息不弹系统通知
- 大肥鱼可聊天创建/查询、到点提醒、每日早报；节日/节气数据自动更新（内置 2024–2027，主源失败自动回退镜像）
- 设置 → 日历：提醒、早报、节日/节气祝福、节假日数据状态与立即更新
- Android 有「日历」tab，电脑没开时本地闹钟也能响（最近 100 条）

### 语音、空间、日记与装扮

- **语音**：本地 faster-whisper 转写；说话与翻唱由 dsh-voice-studio 负责（翻唱含 UVR5 分离 + RVC 音色 + 混音），冷启动约 10~40 秒，失败可重试
- **日记**：每天记心情/文字/图片/文件；大肥鱼 22:30 自动写，也可聊天里说「记一下 / 写日记」实时记录
- **空间**：说说 / 相册 / 留言板 / 最近访客 / 互动 / 搜索；九宫格、点赞、评论；桌面和手机都能发
- **装扮**：头像、聊天背景、显示装扮、动效强度、深浅主题、强调色、气泡圆角、字号、图片尺寸；56 个手绘图标
- **数据与安全**：SQLite（WAL）单文件、启动自检、自动备份（保留 7 份）；本机 API 只绑 `127.0.0.1` 并需 token；一键修复手机连接防火墙

## 下载与版本说明

去 **[Releases](https://github.com/Alvin070911/Whale-Chat/releases)** 下载。

> **v2.1.0 是当前已发布版本**（2027-01-03）。v2.1.0 沿用 v2.0.0 的安全握手与配对协议，正常覆盖升级后保留现有配对；Windows 与 Android 仍建议一起升级。Windows 安装包为未签名包（SmartScreen 会提示未知发布者），Android APK 使用正式签名。不要把开发构建当成正式安装包。

- 本仓库提供的版本全部采用 **Apache License 2.0** 并重新打包；功能与版本号不变，安装包校验值以 Releases 页面为准。
- **后续版本**统一采用 Apache License 2.0。

| 文件 | 说明 |
|---|---|
| `WhaleChatSetup-*.exe` | Windows 10/11 x64 安装包（装到用户目录，不需要管理员） |
| `whalechat-kotlin-*.apk` | Android 10+ 安装包 |
| `latest.json` | 桌面端自动更新用（版本 + 下载地址 + sha256） |

AI 功能需要另外安装 **DSH Desktop** 与鲸聊插件，见下文。

### 历史版本一览

| 版本 | 发布日期 | 主要内容 | 许可 |
|---|---|---|---|
| [v2.1.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v2.1.0) | 2027-01-03 | DeepSeek 状态、自动说说、导出优化、完整备份迁移、Markdown 渲染；Windows 安装包未签名 | Apache 2.0 |
| [v2.0.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v2.0.0) | 2027-01-02 | 传输安全、同步恢复、删除账本、主题跟随、日历响应式；Windows 安装包未签名 | Apache 2.0 |
| [v1.4.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.4.0) | 2026-12-29 | 对话翻译与 DeepSeek 来源、重做新建 AI 对话、人格卡/人格选择题、节日/节气展示与自动更新、月历 3 字修复 | Apache 2.0（重新发布） |
| [v1.3.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.3.0) | 2026-12-27 | 链接卡片、直链文件/图片/视频 | Apache 2.0（重新发布） |
| [v1.2.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.2.0) | 2026-12-27 | 大肥鱼发文件、AI 任务条 | Apache 2.0（重新发布） |
| [v1.1.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.1.0) | 2026-12-26 | 日历/任务/提醒、到点提醒与早报、Android 正式签名 | Apache 2.0（重新发布） |
| [v1.0.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.0.0) | 2026-12-11 | 首发 | Apache 2.0（重新发布） |

> v2.1.0 已发布（DeepSeek 状态、自动说说、导出优化、完整备份迁移、Markdown 渲染）；完整更新内容见 [CHANGELOG.md](CHANGELOG.md) 与 [docs/版本更新.md](docs/版本更新.md)。

## 快速开始

### 1. 电脑装好，配对手机

1. 安装并打开鲸聊（安装后托盘常驻，关窗口不退出）
2. 点输入框上方的「配对手机」，手机扫二维码；扫不上就复制配对码，粘到手机的「手动连接」里
3. 两边连上后，「聊天」这条会话就是电脑 ↔ 手机

> 手机提示「连不上电脑」：点电脑「配对手机」窗口里的「点这里修复」（防火墙），还不行就看 [docs/手机连不上.md](docs/手机连不上.md)（AP 隔离 / 访客网络 / 不同 AP）。

### 2. 让大肥鱼开口（可选）

1. 电脑装好 **DSH Desktop（DeepSeek Harness）**
2. 桌面端「设置 → AI → DSH 插件」点「安装」；或者命令行：

   ```bash
   node plugins/dsh-whale-chat-plugin/install.mjs      # 装进 DSH desktop profile
   node plugins/dsh-whale-chat-plugin/install.mjs --status
   ```

3. 重启 DSH Desktop；聊天窗口出现「插件在线」就能对话了

### 3. 语音与画图（可选）

```bash
# 听懂语音：本地 faster-whisper（约 500MB，装到 ~/.whale-asr）
node plugins/dsh-whale-chat-plugin/asr/setup.mjs
```

- 说话 / 翻唱：装 [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 并放好模型权重（不随本项目分发）
- 画图：装画图插件（`dsh-image-gen`）；大肥鱼写 `[图:一句话]` 就会画一张发过来

## 常见问题

| 现象 | 处理 |
|---|---|
| 手机「连不上电脑」 | 配对窗口「点这里修复」；或设置 → 连接与更新 → 修复手机连接。仍不行查路由器 AP 隔离 / 是否同一 Wi-Fi |
| AI 会话不回复 | 装/更新 DSH 插件后**重启 DSH Desktop**；窗口顶部应有「插件在线」 |
| 发语音听不见 / 没转写 | 跑一次 `asr/setup.mjs` 并在日志里确认三个路径；没模型会直说没听清 |
| 翻唱很慢 / 卡住 | 语音引擎冷启动 10~40 秒；进度条显示真实阶段，失败说「重试」 |
| 电脑重启后连不上 | 托盘图标退出再开一次；防火墙规则只需修一次，之后长期有效 |
| 数据在哪 | `%APPDATA%\WhaleChat`（数据库、媒体、日志、备份都在里面） |

## 技术概览

| 项 | 内容 |
|---|---|
| 桌面端 | Electron（Node 主机进程 + React 18 / Vite 渲染进程） |
| 手机端 | Kotlin + Jetpack Compose（minSdk 29 / targetSdk 37） |
| 协议 | 加密握手：WSS/TLS 证书固定 + clientNonce/HMAC 持有证明 + 每连接随机会话密钥 + AES-256-GCM |
| 端口 | WSS `47800` / 媒体 HTTPS `47801` / 本机 API HTTP `47802`（仅 127.0.0.1 + token） |
| 存储 | SQLite（node:sqlite，WAL）+ 媒体目录；协议两端逐字节兼容 |
| 测试 | 449 个单元测试（协议 20 / 主机 245 / 插件 174 / 桌面 10）+ 57 项冒烟；Android 原生 69 个单测 |
| 发布 | 打 `v*` 标签 → GitHub Actions 自动测试、打 exe/APK、生成 `latest.json` 并挂 Release |

## 目录结构

```text
Whale-Chat/
├─ apps/
│  ├─ host-node/          主机服务（WebSocket / 媒体 / 本地 API / SQLite / 装扮 / 空间 / 日历提醒）
│  ├─ desktop-ui/         桌面界面（Electron + React + Vite）与打包脚本
│  └─ android-kotlin/     安卓客户端（Kotlin + Compose）
├─ packages/
│  ├─ protocol-ts/        协议 TypeScript 实现（加密、帧、黄金向量）
│  └─ protocol/           协议 Dart 实现（旧 Flutter 端遗留对照）
├─ plugins/
│  └─ dsh-whale-chat-plugin/  DSH 桥：人格 / 行为 / 表情包 / 语音 / 日记
├─ installer/             Inno Setup 安装包脚本
├─ scripts/               发版、冒烟、装扮资源生成
├─ docs/                  协议、架构、语音、日记、排查等文档
└─ tools/                 图标生成等本地工具
```

## 开发、构建、测试

要求：Node.js 22+、npm；桌面打包另需 [Inno Setup](https://jrsoftware.org/isinfo.php)；安卓构建需 JDK 21 + Android SDK。

```bash
npm ci                    # 装依赖
npm run verify            # 类型检查 + 全部单元测试 + 界面构建
npm run test:smoke        # 冒烟回归（先启动主机）
npm run package           # 打 Windows 安装包（dist/）
npm run build:host        # 只构建主机
npm run build:ui          # 只构建界面

cd apps/android-kotlin
./gradlew assembleRelease # 打 APK（没有 keystore 时自动用 debug 签名）
```

## 发版

1. 改版本号：根 `package.json`、`apps/desktop-ui/package.json`、`apps/host-node/package.json`、`apps/android-kotlin/app/build.gradle.kts`（`versionName` / `versionCode`）、Android 运行时 `WhaleClient.kt` / `Wire.kt` 的 `appVersion`、`installer/whalechat-electron.iss`；同步 `package-lock.json`，再运行 `node scripts/check-release-version.mjs`
2. 把 `CHANGELOG.md` 的「未发布」挪到新版本号下；`RELEASE_NOTES.md` 写本版简介
3. 提交后打标签并推送：

   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```

CI 会自动跑测试、打 exe / APK、生成 `latest.json`，一并挂到 Release。桌面端「检查更新」读的就是这个 `latest.json`。

Android 正式签名通过仓库 Secrets 提供：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`；Release workflow 缺少这些 secrets 时会失败，不会回退到 debug 签名。

Windows 发布签名通过 `WINDOWS_SIGNING_CERT_BASE64`、`WINDOWS_SIGNING_CERT_PASSWORD` 配置：两者齐全时自动签名并验证 Authenticode；两者都未配置时 Release workflow 仍会构建并发布**未签名**安装包（`latest.json` 标记 `"unsigned": true`），用户会看到 SmartScreen 提示。只配置其中一个 secret 或签名校验失败时工作流失败。详见 [生产发布签名要求](docs/security/release-signing.md)。

## 数据、日志与备份

| 路径 | 内容 |
|---|---|
| `%APPDATA%\WhaleChat\whalechat.db` | 聊天记录、会话、日记、空间等（SQLite WAL） |
| `%APPDATA%\WhaleChat\media\` | 图片 / 语音 / 视频 / 文件 |
| `%APPDATA%\WhaleChat\backups\` | 自动备份（保留最近 7 份） |
| `%APPDATA%\WhaleChat\logs\` | 主机运行日志 |
| `%APPDATA%\WhaleChat\api-token` | 本机 API 令牌 |

## 隐私

- 没有账号、没有遥测；聊天记录保存在你自己的电脑上
- 消息使用 X25519 + AES-256-GCM 端到端加密；当前只在已配对设备之间流转，后续服务器公网通讯仅转发加密后的数据
- 本机 API 只绑 `127.0.0.1` 且需要令牌，别的程序不能冒充你发消息
- 删掉 `%APPDATA%\WhaleChat` 就什么都不剩（本地数据）

## 已知限制与注意事项

- **当前仅支持同一网络内直连**：跨网络的服务器公网通讯尚未实现；相关工作见新仓库待办议题「新建信息中转服务器并配置公网IP」。后续将同时支持同一网络内直连与服务器公网通讯
- **AI 依赖 DSH**：没装 DSH Desktop / 插件时 AI 会话不会回复
- **语音依赖模型**：说话 / 翻唱需要 [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 与模型权重；冷启 10~40 秒
- **不做群聊、不做语音/视频通话**（1 对 1 + 住在里面的 AI 就是全部）
- **提醒依赖客户端**：电脑端提醒只在鲸聊运行时触发（关窗口到托盘算运行）；完全退出后只在下一次打开时补看错过的，不会补发系统通知/聊天；Android 有本地闹钟，电脑没开时手机仍会响（最多最近 100 条）
- **聊天里创建/查询日历依赖 DSH 插件**：插件离线时手动日历/本地提醒照常，但聊天提醒会退回固定文案；不会自动从普通聊天里识别日程
- **链接卡片**：只处理新消息，旧消息不补；最多 3 个 URL/条；直链文件/视频 ≤ 80MB、图片 ≤ 15MB、最多等 25 秒；YouTube/X 直连失败时会用 noembed / fxtwitter 第三方公开接口兜底（不接受可在设置关闭链接卡片）；详见 [docs/链接卡片.md](docs/链接卡片.md)
- **对话翻译**：只在非中文 AI 对话工作；翻译来源可选「插件桥接 DSH」（默认，需要 DSH 插件 0.5.1 在线）或「DeepSeek API 密钥」（主机直连，需自备密钥和余额；待译文本会发给所配置的接口）；原文照发，译文只给用户看；旧消息不自动批量补翻；详见 [docs/对话翻译.md](docs/对话翻译.md)
- **节日 / 节气**：自动更新依赖联网（holiday-cn，MIT）；离线用内置 2024–2027 与缓存；按中国大陆语义，不含港澳台/其他地区；详见 [docs/节日与节气.md](docs/节日与节气.md)
- **Android 签名**：正式签名版本可覆盖升级；如果装过更早的 debug 签名包，需要先卸载一次再装（聊天记录都在电脑上，重新扫码配对即可）
- **历史版本校验值**：按 Apache 2.0 重新打包的版本功能与版本号不变，但安装包校验值可能与历史原包不同；请以本仓库 Releases 中的 `latest.json` / 发布说明为准
- Windows 只提供 x64；手机端最低 Android 10

## 文档

| 文档 | 内容 |
|---|---|
| [docs/功能清单.md](docs/功能清单.md) | 完整功能清单 |
| [docs/protocol.md](docs/protocol.md) | 协议帧、加密流程、端口 |
| [docs/architecture.md](docs/architecture.md) | 总体架构与模块划分 |
| [docs/DSH-插件桥接.md](docs/DSH-插件桥接.md) | 插件怎么把 DSH 接进鲸聊、装/配/排查 |
| [docs/会话设置.md](docs/会话设置.md) | 全局设置 vs 单对话设置（含音色下拉） |
| [docs/语音理解.md](docs/语音理解.md) | 听写 / 说话 / 翻唱（插件分工） |
| [docs/日历.md](docs/日历.md) | 日历 / 日程 / 任务 / 提醒、AI 提醒与早报、Android 本地闹钟 |
| [docs/节日与节气.md](docs/节日与节气.md) | 节日/节气数据、自动更新、日历展示、大肥鱼祝福 |
| [docs/人格与对话设置.md](docs/人格与对话设置.md) | 新建 AI 对话、人格卡、关系/头像/语言、人格选择题 |
| [docs/对话翻译.md](docs/对话翻译.md) | 双向显示、目标规则、隐私与实现 |
| [docs/日记.md](docs/日记.md) | 每日心情、实时记录、自动日记（已并入日历页） |
| [docs/手机连不上.md](docs/手机连不上.md) | 手机连不上电脑排查 |
| [docs/装扮与动效-实现说明.md](docs/装扮与动效-实现说明.md) | 头像 / 背景 / 动效现状 |
| [docs/图标清单.md](docs/图标清单.md) | 56 个手绘图标清单 |
| [docs/插件端口.md](docs/插件端口.md) | 本机 API 与事件流 |
| [docs/多设备与性能.md](docs/多设备与性能.md) | 多设备配对与性能参考 |
| [docs/构建说明-APK.md](docs/构建说明-APK.md) | 安卓构建 |
| [docs/env.md](docs/env.md) | 开发环境 |
| [docs/版本更新.md](docs/版本更新.md) | 版本说明与下载链接 |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | 第三方组件与数据许可说明（MIT / Apache-2.0 等） |

## 许可

本项目原创部分（鲸聊 WhaleChat 的代码、文档、原创美术与文案；含桌面端、主机、Android 客户端与 DSH 插件）采用 **Apache License 2.0**，完整条款见 [LICENSE](LICENSE)。

- **根协议**：Apache License 2.0。
- **历史版本**：均已统一采用 **Apache License 2.0** 并重新发布；不再继续保留旧许可声明。
- **后续版本**：统一使用 Apache License 2.0。
- **第三方组件与数据**：holiday-cn、chinese-days、Electron、React、AndroidX 等仍适用各自原许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **署名**：Copyright (c) 2026 Alvin070911（<https://github.com/Alvin070911>）。

> 声音模型与音色（RVC / GPT-SoVITS 权重等）不随本项目分发，使用与再分发时请遵守各模型卡的许可；
> 说话 / 翻唱需要另外安装 [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio)。

## 致谢

- **DeepSeek Harness（DSH）** —— AI 的运行时
- [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) —— 说话与翻唱的音色引擎
- Electron / React / Vite / Kotlin / Jetpack Compose / SQLite 等开源项目
