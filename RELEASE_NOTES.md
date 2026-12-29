# 鲸聊 WhaleChat v1.3.0 · 网址变卡片，文件图片视频直接到聊天

> **Apache 2.0 重新发布说明**：本版本功能与版本号不变，现按 **Apache License 2.0** 重新发布；安装包为重新构建。下载：<https://github.com/Alvin070911/Whale-Chat/releases/tag/v1.3.0>；校验值以 Releases 页面为准。


> v1.2.0 让大肥鱼会把文件发进来、并显示他正在干什么；v1.3.0 把聊天里的网址变成微信风链接卡片，文件/图片/视频直链直接下载成原生消息。

协议仍是 **v1**，端口与数据结构兼容。桌面端直接覆盖安装，旧数据自动备份、自动迁移，不用重新配对手机；Android 从 v1.2.0 可直接覆盖升级。

---

## 一、这一版新增

### 1. 网址 → 微信风链接卡片

- 聊天里发 `http(s)://…`、`www.…` 或裸域名（`bilibili.com/video/…`、`example.com`）自动识别，**电脑、手机、大肥鱼回复**都处理；旧消息不补卡片
- **和翻唱/任务条一样的“一条消息里”排版**：URL 前面的文字 → 第一行；URL → 第二行整张卡片；URL 后面的文字 → 第三行；URL 在开头/结尾时只有两行；URL 后的句读不单独成行
- 一条最多 3 个 URL；多个卡片按顺序排，中间文字保留；第 4 个起保持原 URL 文本
- 卡片参考微信：标题最多 2 行、摘要最多 2 行、底部站点行（favicon/品牌徽标 + 站点名 · 域名）、右侧 64×64 缩略图；没图时文字占满整行；深浅色都适配
- 点击整张卡片用系统默认浏览器打开原 URL；失败 URL 留在文字里可点击；旧消息（没有 segments）完全沿用原渲染

**v1.3.0 支持站点**：

| 站点 | 卡片内容 |
|---|---|
| **哔哩哔哩**（含 b23.tv 短链） | 封面、标题、UP主、时长、播放/弹幕；大封面视频卡 |
| **GitHub 仓库** | owner/repo、描述、Star/Fork、语言、owner 头像；issue 等页面用 OG / 品牌卡 |
| **网易云音乐**（歌曲/歌单） | 歌名/歌单、歌手、封面；`#/song?id=` 自动归一化；音乐卡 |
| **YouTube** | 标题、频道、缩略图；视频卡 |
| **X** | 作者、@handle、正文、点赞/转发、头像/图片；社交卡 |
| **Discord** | 服务器名、描述、成员/在线、图标 |
| **ChatGPT / Claude / Grok / Gemini / WorkBuddy**（国内 + 国际） | 页面 OG；登录/地区限制/抓不到时品牌兜底卡 |
| **通用网页**（博客/文章/知乎等） | Open Graph / Twitter Card / title / description / 主图 / favicon |
| **文件 / 图片 / 视频直链** | 真下载 → 原生 file / image / video 消息（见下） |

### 2. 文件、图片、视频直链：真的下载下来

- **文件链接**（PDF / Word / Excel / PPT / ZIP / RAR / 7Z / TXT / MD / CSV / EPUB / APK / 音频等）→ 主机下载后发成**原生文件消息**，桌面和手机都能保存/打开；文件名支持 Content-Disposition 与中文
- **图片直链**（jpg/png/gif/webp/bmp/avif/svg/ico）→ 下载成**原生图片消息**（图片卡）
- **视频直链**（mp4/webm/mov/m4v）→ 下载成**原生视频消息**（视频卡）
- 直链 URL 单独一条消息时，直接变成一条原生消息；如果前后还有文字，文字各自成条、资源消息夹在中间（顺序不变）；网页链接仍然保持文字-卡片-文字同一条
- 上限：文件/视频 ≤ 80MB、图片 ≤ 15MB、最多等约 25 秒；超过/失败按“保留原 URL”处理，不阻塞消息
- 直链由主机真实下载并写入 media 库，客户端只走现有本地媒体通道，不直接访问外网

### 3. 大肥鱼回复里的链接（插件 0.3.3）

- 大肥鱼回复里带 URL 时，整段作为**一条** `/reply` 发（不再按空格拆成多个气泡），主机才能拼出 文字-卡片-文字 同条消息
- 链接消息不故意打错字、不撤回（避免 URL 被改坏或卡片还没生成就被撤回）；Markdown 链接保留 URL
- 其它回复（表情、语音、画图、发文件、任务条、日历）行为不变

### 4. 开关与隐私

- 桌面「**设置 → 外观 → 链接卡片**」可关（`prefs.linkCards`，默认开）；Android 跟随主机设置；关闭后不抓取、不下载，所有消息原样纯文本发送
- 只抓公网 http(s)：内网 IP、`127.0.0.1`、`localhost`、`.local`、`.internal` 等不抓取；不执行 JS、不带 Cookie/登录态
- 网页卡片等待最多约 4 秒（标题/摘要/图/favicon 都算在内）；同一 URL 主机进程内缓存 24h；图片/favicon/头像落主机 media 库
- 只处理新消息；编辑带卡片的消息会退回纯文本（不重新抓取）

### 5. 平台与版本

- 桌面 / 主机 / 安装包 **1.3.0**；Android **1.3.0**（versionCode **8**）；DSH 插件 **0.3.3**
- 单元测试 **307**（协议 19 / 主机 153 / 插件 135）；冒烟 **57**；Android **5** 个单测

---

## 二、升级与安装

### Windows（10/11 x64）

1. 下载 `WhaleChatSetup-1.3.0.exe`，双击安装（装到用户目录，不需要管理员权限）
2. 可直接覆盖 v1.2.0 / v1.1.0 / v1.0.0：数据库自动备份、旧数据保留，不用重新配对手机；聊天、文件、日历、日记都在
3. 启动后右下角显示 `v1.3.0`；安装包附带插件 0.3.3
4. DSH 里的插件需要更新到 **0.3.3** 并重启 DSH：桌面「设置 → AI → DSH 插件」点安装，或 `node plugins/dsh-whale-chat-plugin/install.mjs`，然后重启 DSH Desktop

### Android（10 及以上）

1. 下载 `whalechat-kotlin-1.3.0.apk`（versionName 1.3.0 / versionCode 8）
2. **签名说明**：v1.1.0 起使用正式签名。从 v1.1.0 / v1.2.0 可直接覆盖升级到 v1.3.0；如果手机里还是 v1.0.0 Release 或更早的 debug 签名包，需**先卸载旧版**再装（聊天记录在电脑上，重新扫码配对一次即可）
3. 打开 →「扫码配对」；已配对的手机升级后无需重新配对

### 让大肥鱼也会用链接（可选）

- 人类发消息变卡片/下载直链：靠的是**新的桌面/主机**，装好 1.3.0 即可（Android 新包负责渲染）
- **大肥鱼/AI 回复带 URL** 也需要插件 **0.3.3**：旧插件（0.3.2 及以前）会把带 URL 的回复按空格拆成多个气泡，拿不到“文字-卡片-文字”同条
- 不装插件时：聊天、链接卡片（人类消息）、手动日历、本地提醒照常；大肥鱼不会在聊天里发文件/查日历/参与链接消息

---

## 三、验证

- **单元测试 307 个**：协议 19 / 主机 153 / 插件 135，全部通过；**冒烟 57 项**全过；Android 新增 5 个单测
- 新增覆盖：URL/裸域名/标点/邮箱/版本号、HTML 元数据、B站/GitHub/网易云/YouTube/X/Discord/AI 品牌兜底、文件/图片/视频直链、多 URL 上限、缓存、内网 SSRF、文字-卡片-文字、资源前后文字、编辑清 segments、手机原 id、开关关闭不抓取、插件链接消息不拆条、Markdown 链接保留
- **真实网络抽查**（2026-12-27）：B站 393ms、GitHub 1078ms、网易云 435ms（封面 6.8MB）、YouTube 251ms（noembed 兜底）、X 2858ms（fxtwitter 兜底）、WorkBuddy 265ms、PDF 直链 1396ms、图片直链正常
- **桌面实机**：一个会话内生成 9 张真实卡片（B站/GitHub/网易云/X/YouTube/WorkBuddy/Discord/裸域名等）+ PDF 文件 + 图片；文字-卡片-文字、URL 首尾、开关关闭纯文本/开启卡片、抓取失败保留原文均验证
- **Android 实机**（模拟器）：收到 B站卡片（真实封面/favicon）、PDF 文件卡、图片卡；从 Android 发 GitHub 链接也成功变卡片
- 桌面/Android 截图：`build/desktop-live-full2.png`、`build/android-live-cards4.png`、`build/android-live-send.png`；CI 运行 52080803486（主分支）

**说明**：部分站点（Discord / ChatGPT / Claude / Grok / Gemini）在本机当前网络被阻断或只返回登录墙，此时发**品牌兜底卡**（域名 + 品牌徽标 + 说明），换到可直连的网络后会使用真实标题/图片；YouTube / X 直连失败时分别用 noembed.com / api.fxtwitter.com 兜底。

---

## 四、已知限制

- **只处理新消息**；上线前的旧链接消息不会补卡片，仍按原文显示（旧客户端/旧消息看到的是 `payload.text` 原文）
- 一条最多 3 个 URL；资源直链上限见上；需要登录或 JS 渲染的页面只取公开 HTML/API，取不到就兜底
- YouTube / X 的图片 CDN 在当前网络常不通，会出现无图卡片；标题/作者/正文仍正常
- 直链下载会阻塞该条消息直到完成/超时（网页卡片最多约 4 秒；直链最多约 25 秒）；大文件接近 80MB 时 AI 回复也会等
- 视频直链下载后 `durationMs` 写 0，由播放器读取实际时长；超大视频/文件超时失败会保留原 URL
- 链接卡片缓存仅在主机进程内有效（24h），重启后重新抓；媒体内容本身按内容寻址保存在 media 库
- 引用/会话列表/搜索仍使用 `payload.text`（含 URL）；编辑带卡片消息会退回纯文本
- **隐私**：只有 YouTube / X 直连失败时会把该 URL 发给 noembed.com / api.fxtwitter.com 这两个第三方公开服务换取公开元数据（不发送账号/Cookie/聊天内容）；不接受可在设置里关闭链接卡片
- 不做群聊、不做语音/视频通话；Windows 仅 x64；Android 最低 10

---

## 五、下载与文档

- Release 资产：`WhaleChatSetup-1.3.0.exe`、`whalechat-kotlin-1.3.0.apk`、`latest.json`
- 桌面端「检查更新」读取 `latest.json`
- [README](https://github.com/Alvin070911/Whale-Chat/blob/main/README.md) · [CHANGELOG](https://github.com/Alvin070911/Whale-Chat/blob/main/CHANGELOG.md) · [链接卡片](https://github.com/Alvin070911/Whale-Chat/blob/main/docs/链接卡片.md) · [日历说明](https://github.com/Alvin070911/Whale-Chat/blob/main/docs/日历.md) · [DSH 插件桥接](https://github.com/Alvin070911/Whale-Chat/blob/main/docs/DSH-插件桥接.md) · [功能清单](https://github.com/Alvin070911/Whale-Chat/blob/main/docs/功能清单.md)

---

## 六、隐私与许可

- 没有账号、没有遥测；消息只在配对设备间流转，X25519 + AES-256-GCM 加密
- 文件 / 聊天记录 / 日记都在本机；删掉 `%APPDATA%\WhaleChat` 就彻底消失
- 本项目以 **Apache License 2.0** 许可开源；声音模型与音色不随仓库分发，使用/再分发请遵守各自模型卡许可

遇到问题先看 `%APPDATA%\WhaleChat\logs\`（或「设置 → 导出诊断」），把现象和日志尾巴发到 Issues。

**鲸聊 · 一间只属于你们的聊天室。**
