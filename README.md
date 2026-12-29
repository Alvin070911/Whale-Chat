<div align="center">
  <img src="apps/desktop-ui/assets/icon-256.png" width="112" alt="鲸聊" />

  <h1>鲸聊 WhaleChat</h1>

  <p><strong>一间只属于你们的聊天室。</strong><br />
  电脑是主机，手机是客户端；消息端到端加密；<br />
  屋里还住着一条叫「大肥鱼」的 AI 鲸鱼：会聊天、会写日记，也会帮你记日程和提醒。</p>

  <p>
    <img src="https://img.shields.io/badge/version-1.3.0-fb7299" alt="version" />
    <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64%20%C2%B7%20Android%2010%2B-3d7dff" alt="platform" />
    <img src="https://img.shields.io/badge/tests-307%20unit%20%2B%2057%20smoke-37b24d" alt="tests" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="license: Apache 2.0" /></a>
  </p>

  <p>
    <a href="https://github.com/Alvin070911/Whale-Chat/releases">下载</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#常见问题">常见问题</a> ·
    <a href="#文档">文档</a> ·
    <a href="CHANGELOG.md">更新记录</a>
  </p>
</div>

---

## 它是什么

市面上的聊天软件都要求你把消息交给别人的服务器。可很多时候你想聊的人就在同一个屋檐下、
同一个 Wi-Fi 里，却还要绕地球一圈。

鲸聊只做一件事：**让信任的人安全地说话。**

- 电脑（Windows）当主机，手机（Android）当客户端，扫码配对后就是一条加密直连
- 消息用 **X25519 → HKDF-SHA256 → AES-256-GCM** 加密
- 没有账号、没有遥测；聊天记录就是电脑上的一个 SQLite 文件
- 主机跑在你自己电脑上，所以 **AI 也能住进来**：DSH（DeepSeek Harness）插件让大肥鱼收发消息、
  发表情、说话、唱歌、写日记，也会帮你记日程、任务和提醒

v1.0.0 是第一个正式版，v1.1.0 加入日历 / 任务 / 提醒，v1.2.0 让大肥鱼会发文件、并显示他正在干什么，v1.3.0 让聊天里的网址自动变成微信风链接卡片、直链文件/图片/视频直接到聊天。协议 v1、数据结构与端口保持固定，1.x 之内升级不会丢聊天记录；桌面端直接覆盖安装即可，Android 升级时的签名说明见 [Release v1.3.0](https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.3.0)。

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

跑在电脑上的 **DSH 插件** 里，不是调云端 API。每个 AI 会话都可以有自己的人设、拟人参数和音色。

> 插件只在鲸聊客户端开着时工作：鲸聊关了就休眠（不主动开口、不写日记、不查音色、不做到点 AI 提醒/早报），只低频等重连，不会在后台偷偷调模型。

| 能力 | 说明 |
|---|---|
| 人格 | 九段编辑器（开头三句 / 硬格式 / 称呼 / 怎么说话 / 不许说 / 情绪 / 底线 / 短语库 / 示例），可导入导出 `.md` |
| 行为层 | 走神不回 5%、观望 8~25 秒、手滑打错字 3%、发完撤回 2%、主动开口每天 ≤2 次，全部可调 |
| 会发表情包 | 回复里写 `[表情:名字]` 就真的把那张图发出去（支持模糊匹配） |
| 会画图 | 画图插件负责画，桥接把生成好的图转发到聊天里（写 `[图:一句话]` 触发） |
| 会说话 | [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 负责合成，桥接把语音发送到聊天里（写 `[说:要念的话]` 触发） |
| 会发文件 | 让大肥鱼把电脑上的文件发给你时，它用 DSH 的 `present` 提交交付物；插件自动上传并以大肥鱼身份发成文件消息（docx / pdf / 图片 / 压缩包等，单文件 ≤ 200MB，一轮最多 5 个）。v1.2.0 起（需插件 0.3.1+，随 v1.2.0 的 0.3.2 已含） |
| 会汇报进度 | 和翻唱一样，输入框上方任务条显示大肥鱼正在干什么：`正在想…` / `正在配音…`（提示可能要等 10~40 秒）/ `正在画图…` / `正在发文件…`；文字回复发完即收起，配音/画图/文件完成后显示 8 秒 `配音好了` 等。v1.2.0 起 |
| 会认链接、发卡片 | 聊天里发网址（带协议 / `www.` / 裸域名）自动变微信风卡片：B站、GitHub、网易云、YouTube、X、Discord、ChatGPT、Claude、Grok、Gemini、WorkBuddy 定制/品牌卡 + 通用网页；文字-卡片-文字同一条消息；文件直链自动下载成文件消息，图片/视频直链成图片卡/视频卡；默认开，设置里可关。v1.3.0 起 |
| 可以不回 | 输出 `[Skip]` 这一轮一条都不发，不硬接话 |
| 会记日历 | 聊天里说「提醒我明天 9 点开会 / 周五交周报」就写进日历；问「明天有什么安排」会照 7 天清单回答，不瞎编 |
| 会提醒 | 到点发固定文案（不调模型，手机也能收到）或 AI 生成一句（失败/离线回退固定文案）；每天早报 08:00；只在客户端开着时 |

### 语音

| 能力 | 说明 |
|---|---|
| 听懂语音 | 语音条 / 音频文件先本地转写（faster-whisper）再交给模型；听不清会直说 |
| 用她的声音说话 | [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 合成，桥接把语音发进聊天；音色在「本对话设置」下拉框里选（只列本机装了的，CPU 冷启 10~40 秒） |
| 翻唱 | 说「翻唱」→ UVR5 分离人声 → 换成你选的 RVC 音色（「本对话设置」下拉框里只列本机真有的）→ 混回伴奏；输入框上方有真实进度条 |
| 失败可重试 | 引擎重启/超时不会甩报错，说「重试」接着来 |

### 日历 · 任务 · 提醒

> 日历 / 任务 / 提醒从 **v1.1.0** 起正式提供；玩法与 AI 指令格式见 [docs/日历.md](docs/日历.md)。链接卡片（v1.3.0 起）见 [docs/链接卡片.md](docs/链接卡片.md)。

- 原「日记」页升级成「日历」：月历看每天有没有日记/日程/任务/提醒，点一天看当天安排 + 那天日记；不再单独有日记入口
- 三类条目：**日程**（起止时间）、**任务**（待办，可不带日期/时间）、**提醒**（内容 + 时间）；可新建/编辑/删除/标完成
- **重复**：每天/每周/每月；**提前** 5/10/15/30 分钟；**稍后** 5/10 分钟；**错过补看**（只补看、不补调 AI）
- **到点**：应用内弹窗（窗口在托盘时也会叫出来）+ Windows 静音系统通知；普通消息仍然不弹系统通知
- **大肥鱼**：聊天里创建/查询日程任务提醒；到点聊天提醒（固定文案不调模型，或 AI 生成；失败/离线回退固定文案）；每天早上播报当天安排（默认 08:00，仅当天有安排、12:00 前可补发）
- **手机**：Android 新增「日历」tab，可看/建/改/完成/删除；日记只读；本地闹钟在电脑没开时也能响（最多最近 100 条，静音高优先级通知）
- 设置 → 日历：弹窗/Windows 通知开关、到点聊天提醒（AI / 固定 / 不发）、早报开关与时间
- 详细玩法、AI 指令格式、限制见 [docs/日历.md](docs/日历.md)

### 日记

- 日记搬进「日历」页：点哪天就写哪天、看哪天；每天可记心情（开心 / 平静 / 想你 / 累 / 困 / 难过 / 生气 / 兴奋），可以只记心情不写字
- 支持图片 / 表情包 / 文件；两个人的日记都在里面
- **大肥鱼每天写**：22:30 自动写，先读当天聊天记录再写「今天做了什么」；只在鲸聊客户端开着时写（关了不会在后台生成），凌晨打开补昨天
- **实时记录**：聊天里说「记一下 / 写日记 / 把昨天的记下来」就记进日记本，只回一句「记下了」
- 提到的某天会翻出那天的日记再回答，不瞎编

### 空间

说说 / 相册 / 留言板 / 最近访客 / 最近互动 / 空间概况 / 搜索 / 时间线分组。
九宫格图片、点赞、评论（可回复、可删自己的），桌面和手机都能发。

### 装扮与外观

- **头像**：我和大肥鱼各一张，可上传 / 下载 / 恢复默认
- **聊天背景**：内置渐变 + 自定义上传（附模板），可下载当前背景
- **显示装扮**总开关；动效强度（跟随系统「减少动画」/ 全开 / 减弱）
- 主题：深浅色、强调色、气泡圆角、字号、图片 / 表情包尺寸
- **56 个图标全部手绘**（24×24 画布、1.5 线宽、圆头圆角），桌面 SVG 与安卓 VectorDrawable 同一份几何

### 数据与安全

- SQLite（WAL）单文件，启动自检 + 自动备份（`backups/`，保留 7 份）
- 本机 API 只绑 `127.0.0.1`，改状态要带主机生成的 `x-whale-token`
- 手机连不上时有「一键修复防火墙」

## 下载

去 **[Releases](https://github.com/Alvin070911/Whale-Chat/releases)** 下载最新的：

| 文件 | 说明 |
|---|---|
| `WhaleChatSetup-*.exe` | Windows 10/11 x64 安装包（装到用户目录，不需要管理员） |
| `whalechat-kotlin-*.apk` | Android 10+ 安装包 |
| `latest.json` | 桌面端自动更新用（版本 + 下载地址 + sha256） |

AI 功能需要另外安装 **DSH Desktop** 与鲸聊插件，见下文。

## 快速开始

### 1. 电脑装好，配对手机

1. 安装并打开鲸聊（安装后托盘常驻，关窗口不退出）
2. 点输入框上方的「配对手机」，手机扫二维码；扫不上就复制配对码，粘到手机的「手动连接」里
3. 两边连上后，「聊天」这条会话就是电脑 ↔ 手机

> 手机提示「连不上电脑」：点电脑「配对手机」窗口里的「点这里修复」（防火墙），
> 还不行就看 [docs/手机连不上.md](docs/手机连不上.md)（AP 隔离 / 访客网络 / 不同 AP）。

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
| 协议 | v1：明文 `hello` 握手 → X25519 → HKDF-SHA256 → 64B 会话密钥 → AES-256-GCM 信封 |
| 端口 | WS `47800` / 媒体 HTTP `47801` / 本机 API `47802`（仅 127.0.0.1 + token） |
| 存储 | SQLite（node:sqlite，WAL）+ 媒体目录；协议两端逐字节兼容 |
| 测试 | 307 个单元测试（协议 19 / 主机 153 / 插件 135）+ 57 项冒烟（`npm run test:smoke`，需主机在跑）；Android 另加 5 个单测 |
| 发布 | 打 `v*` 标签 → GitHub Actions 自动测试、打 exe/APK、生成 `latest.json` 并挂 Release |

## 目录结构

```text
whale-chat/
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

要求：Node.js 22+、npm；桌面打包另需 [Inno Setup](https://jrsoftware.org/isinfo.php)；
安卓构建需 JDK 21 + Android SDK。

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

1. 改版本号：根 `package.json`、`apps/desktop-ui/package.json`、`apps/host-node/package.json`、
   `apps/android-kotlin/app/build.gradle.kts`（`versionName` / `versionCode`）、`installer/whalechat-electron.iss`
2. 把 `CHANGELOG.md` 的「未发布」挪到新版本号下；`RELEASE_NOTES.md` 写本版简介
3. 提交后打标签并推送：

   ```bash
   git tag v1.3.0 && git push origin v1.3.0
   ```

CI 会自动跑测试、打 exe / APK、生成 `latest.json`，一并挂到 Release。
桌面端「检查更新」读的就是这个 `latest.json`。

Android 正式签名通过仓库 Secrets 提供：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`；没有配置时自动退回 debug 签名（只适合本地调试，不能覆盖升级）。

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
- 消息只在配对设备之间流转，X25519 + AES-256-GCM 加密
- 本机 API 只绑 `127.0.0.1` 且需要令牌，别的程序不能冒充你发消息
- 删掉 `%APPDATA%\WhaleChat` 就什么都不剩

## 已知限制

- **当前仅支持同一网络内直连**：不做打洞、不做中继
- **AI 依赖 DSH**：没装 DSH Desktop / 插件时 AI 会话不会回复
- **语音依赖模型**：说话 / 翻唱需要 [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) 与模型权重；冷启 10~40 秒
- **不做群聊、不做语音/视频通话**（1 对 1 + 住在里面的 AI 就是全部）
- **提醒依赖客户端**：电脑端提醒只在鲸聊运行时触发（关窗口到托盘算运行）；完全退出后只在下一次打开时补看错过的，不会补发系统通知/聊天；Android 有本地闹钟，电脑没开时手机仍会响（最多最近 100 条）。
- **聊天里创建/查询日历依赖 DSH 插件**：插件离线时手动日历/本地提醒照常，但聊天提醒会退回固定文案；不会自动从普通聊天里识别日程（避免误记和额外 token）。
- **链接卡片**：只处理新消息，旧消息不补；最多 3 个 URL/条；直链文件/视频 ≤ 80MB、图片 ≤ 15MB、最多等 25 秒；YouTube/X 直连失败时会用 noembed / fxtwitter 第三方公开接口兜底（不接受可在设置关闭链接卡片）；详见 [docs/链接卡片.md](docs/链接卡片.md)。
- **Android 签名**：v1.1.0 起 APK 使用正式签名；v1.1.0 / v1.2.0 / v1.3.0 之间可直接覆盖升级。如果装过 v1.0.0 Release 或更早的 debug 签名包，需要先卸载一次再装 v1.1.0+（聊天记录都在电脑上，重新扫码配对即可）；之后 1.x 可直接覆盖升级。
- Windows 只提供 x64；手机端最低 Android 10

## 文档

| 文档 | 内容 |
|---|---|
| [docs/功能清单.md](docs/功能清单.md) | 完整功能清单（介绍视频 / 首发简介用） |
| [docs/protocol.md](docs/protocol.md) | 协议帧、加密流程、端口 |
| [docs/architecture.md](docs/architecture.md) | 总体架构与模块划分 |
| [docs/DSH-插件桥接.md](docs/DSH-插件桥接.md) | 插件怎么把 DSH 接进鲸聊、装/配/排查 |
| [docs/会话设置.md](docs/会话设置.md) | 全局设置 vs 单对话设置（含音色下拉） |
| [docs/语音理解.md](docs/语音理解.md) | 听写 / 说话 / 翻唱（插件分工） |
| [docs/日历.md](docs/日历.md) | 日历 / 日程 / 任务 / 提醒、AI 提醒与早报、Android 本地闹钟 |
| [docs/日记.md](docs/日记.md) | 每日心情、实时记录、自动日记（已并入日历页） |
| [docs/手机连不上.md](docs/手机连不上.md) | 手机连不上电脑排查 |
| [docs/装扮与动效-实现说明.md](docs/装扮与动效-实现说明.md) | 头像 / 背景 / 动效现状 |
| [docs/图标清单.md](docs/图标清单.md) | 56 个手绘图标清单 |
| [docs/插件端口.md](docs/插件端口.md) | 本机 API 与事件流 |
| [docs/多设备与性能.md](docs/多设备与性能.md) | 多设备配对与性能参考 |
| [docs/构建说明-APK.md](docs/构建说明-APK.md) | 安卓构建 |
| [docs/env.md](docs/env.md) | 开发环境 |

## 版本历史

见 [CHANGELOG.md](CHANGELOG.md)。当前版本 **v1.3.0**（2026-12-27）。

## 致谢

- **DeepSeek Harness（DSH）** —— AI 的运行时
- [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio) —— 说话与翻唱的音色引擎
- Electron / React / Vite / Kotlin / Jetpack Compose / SQLite 等开源项目

## 许可

本项目原创部分采用 **Apache License 2.0**，见 [LICENSE](LICENSE)。

- 可使用、修改、分发，须保留版权与许可声明；
- 第三方组件与数据仍适用各自许可；
- 署名：Copyright (c) 2026 Alvin070911（<https://github.com/Alvin070911>）。

> 声音模型与音色（RVC / GPT-SoVITS 权重等）不随本项目分发，使用与再分发时请遵守各模型卡的许可；
> 说话 / 翻唱需要另外安装 [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio)。

