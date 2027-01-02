# DSH 插件：让 AI 住在鲸聊里

AI 不调用云端 API，也不在鲸聊主机里另起 headless 进程。
它跑在 **DSH Desktop** 里，通过鲸聊插件收发消息；插件一断，AI 会话就不回复。

## 安装

桌面端「设置 → AI → DSH 插件」点「安装」→ **重启 DSH Desktop**；或命令行：

```bash
cd plugins/dsh-whale-chat-plugin
node install.mjs            # 装进 ~/.dsh/profiles/desktop
node install.mjs --status   # 看状态
node install.mjs --remove   # 卸载（DSH 重启后生效）
```

装好后聊天窗口顶部显示「插件在线」；没装/没重启显示「插件离线 / 缺 DSH 插件」。

## 它怎么工作

```text
鲸聊界面 ──WS──> 主机 ──SSE /plugin/events──> 插件（DSH 进程内）
                                              │
                                              ├─ /conversations 拉会话列表
                                              ├─ sessionController.create / prompt
                                              ├─ session/event 收文本 + present 交付物 → 拆气泡 / 发文件
                                              ├─ POST /reply、/send-media、/task 回消息 / 报进度
                                              ├─ POST /diary、/voice-options 等
                                              └─ voice_studio（旧版叫 dfy_voice）/ 画图插件 / faster-whisper
```

- **客户端开着才工作**：SSE 连上 = 鲸聊客户端在跑；断开或没开就休眠——不主动开口、不写日记、不查音色，只按 2s → 3s → 5s 退避重连（日志只记断开/恢复各一次）
- 客户端关闭时，正在生成中的自动 turn 会被 `sessionController.cancel` 取消，不再继续烧 token
- **SSE 是主通道**：新消息、会话列表变化、回执都主动推；主机每 20 秒发一次心跳保持连接
- 收到没见过的会话 id（例如刚新建的 AI 会话）会先补拉一次 `/conversations`，再决定回不回
- 每个鲸聊会话对应一条 DSH session；新建会话第一轮把人格基准拼进 prompt，之后保持上下文。v1.4 起人格基准 = 本对话人格卡 → 全局人格 → config.persona → DEFAULT_PERSONA；本对话人格变化时下一条消息取消旧 session 并重建（聊天记录保留），语言/关系变化不重建
- 人格 / 行为层 / 本对话覆盖，完整规则见 [会话设置.md](会话设置.md)
- v1.4（插件 0.4.0）：每轮按对话设置追加 `【关系】…` / `【语言】…`（中文不追加语言）；到点/早报也带关系/语言。新的全局人格是原始 Markdown 编辑器 + 下载新参考模板 + 人格选择题；旧九段模板已停用，详见 [人格与对话设置.md](人格与对话设置.md)
- 节日 / 节气（v1.4）：普通聊天按天从主机 `GET /calendar?from=today&to=today` 的 `days[0].festivals` 读取当天节日/节气并注入（有才注入、按天缓存、失败静默重试）；`calendar-chat` 支持 `festivals`，纯节日/安排+节日/纯安排三种 prompt；详见 [节日与节气.md](节日与节气.md)
- 对话翻译（v1.4）：翻译来源为「插件桥接 DSH」（默认）时，SSE `translate` 任务进独立串行队列，用独立「鲸聊 · 翻译」会话生成译文（不碰聊天 session、不带人设/聊天上下文、不调工具、结果不回聊天）；结果 `POST /translate/result`，超时/空/异常回报 `ok:false`；客户端关闭丢弃队列并取消进行中任务，由主机 30 秒超时兜底。设置里也可把翻译来源切到「DeepSeek API 密钥」：主机直连接口，不再经过插件（见 [对话翻译.md](对话翻译.md)）
- 每轮 prompt 带几行硬规则：`[表情:名字]` 发表情包、`[说:…]` 发语音、`[图:…]` 画图、`[Skip]` 不回；发电脑上的文件时用 DSH 的 `present` 工具提交为交付物
- 发文件（插件 0.3.1+，v1.2.0 起）：监听 `deliverables/presented`，把模型 `present` 的文件上传后以 `kind=file`、`sender=dsh` 发到聊天；单文件 ≤ 200MB、一轮最多 5 个、按路径去重；读不到/太大/发送失败会提示
- 正在干什么（插件 0.3.2，v1.2.0 起）：普通消息用 `POST /task` 报进度——`正在想…` → `正在回复…` → `正在配音…`（提示等 10~40 秒）/ `正在画图…` / `正在发文件…` → 完成；文字回复完成立刻 `removed` 收起；配音/画图/文件保留 8 秒完成态
- 链接消息（插件 0.3.3，v1.3.0 起）：大肥鱼回复里带网址时整段作为一条 `/reply`（不按空格拆条、不故意打错字、不撤回），markdown 链接保留 URL；主机负责抓网页/下载直链、生成 `payload.segments` 与原生文件/图片/视频消息，桌面与 Android 渲染卡片。详见 [链接卡片.md](链接卡片.md)
- 日记：22:30 自动写，**仅客户端开着时**；客户端没开就跳过，重新打开后约 15 秒仍在线才补写（凌晨 5 点前补昨天）。聊天里说「记一下」实时写；提到某天会把那天的日记注入 prompt。自动写日记的 prompt 会带人设并要求「不要调用任何工具」，避免被当成代码任务去翻文件
 - 自动发说说（v2.1.0）：默认**每天最多 1 条、两条至少隔 4 小时、23:00–07:00 不发**，仅在鲸聊客户端开着且插件在线时运行（页面会广播刷新）。插件用独立会话「鲸聊 · 大肥鱼说说」带当前人格 + 最近聊天记录生成，prompt 要求不调用工具；正文清洗后 `POST /moments {author:"dsh"}`，不往聊天里发消息；失败只写日志并按最小间隔冷却。重启后按 `GET /moments` 里今天 dsh 的条数与最近时间去重。上限/间隔/安静时段在桌面「设置 → AI → 行为」里改（存 `prefs.ai.behavior`，插件通过 `GET /behavior` 读取）；`cordis.patch.yml` 里 `momentsAutoMaxPerDay: 0` 为彻底关闭
 - 聊天里明确说「发个说说 / 发条动态 / 写条说说」时，prompt 才注入【发说说】规则；模型输出 `[说说]` + 正文，插件解析后以 dsh 发到空间，指令和正文不进聊天，只回「发好啦，去空间看看」。明确让发时不走走神/观望；普通聊天里模型自己写 `[说说]` 不会落库（标记会被抹掉）
- 日历 / 提醒：用户说「提醒我明天 9 点开会」「记一下周五交周报」「明天有什么安排」时，prompt 会注入【日历】规则与接下来 7 天的清单；模型输出 `[提醒 …]` / `[日程 …]` / `[任务 …]` 指令，插件解析后 `POST /calendar` 写进主机日历并移除指令原文，不会把指令发到聊天
- 到点/早报：主机发 `calendar-chat` 事件；插件先认领，再用当前 AI 会话生成一句提醒或 1–3 句早报；忙/超时/失败/插件离线回退固定文案（主机在插件离线时直接发固定文案）。AI 只在客户端和插件都开着时调用，客户端关掉会取消正在生成的自动 turn；错过的提醒不补发聊天、只补看
- 日历设置（弹窗/Windows 静音通知/到点聊天提醒/早报时间）存在主机 `prefs`，在桌面「设置 → 日历」改，不用重启 DSH
- **音色列表**：客户端连上后调用 `voice_studio(action=voices)`（旧版插件是 `dfy_voice`，两种都认）读本机可用音色 → `POST /voice-options` 给主机 →
  桌面「本对话设置」的下拉框只列真实装了的音色（音色模型不会上传）

## 配置（cordis.patch.yml）

插件本体配置在 DSH profile 的 `cordis.patch.yml`（安装脚本会写默认值）：

```yaml
- id: whale-chat
  name: dsh-whale-chat
  config:
    api: http://127.0.0.1:47802
    maxBubbles: 3
    maxChars: 30
    showReasoning: false
    dfyVoiceMode: gpt            # 说话引擎（具体音色在「本对话设置」里选）
    dfyVoiceId: ''               # 空 = 用声音插件里的默认音色
    dfyCoverVoiceId: ''          # 空 = 用声音插件里的默认翻唱音色
    voiceReplyMode: off          # 主人发语音时是否也回语音：off / mirror
    asrEnabled: true
    asrLanguage: zh
    diaryCatchUpDelayMs: 15000   # 客户端打开后等多久再补写漏掉的日记；刚打开就关掉不补
    proactiveCheckMs: 300000     # 主动开口的检查间隔（默认 5 分钟）
    momentsAutoMaxPerDay: 1      # 自动发说说每天上限；0 = 彻底关闭（设置页也打不开）
    momentsAutoMinGapMs: 14400000 # 两条自动说说至少间隔（默认 4 小时）
    momentsAutoQuietStart: 23    # 安静时段开始（本地时间 0–23；和结束相同 = 不设安静时段）
    momentsAutoQuietEnd: 7       # 安静时段结束
    momentsAutoCheckMs: 300000   # 自动发说说的检查间隔（默认 5 分钟）
    calendarTurnTimeoutMs: 25000 # 到点 AI 提醒/早报的模型超时；超时回退固定文案（默认 25 秒，最大 30 秒）
    translateTimeoutMs: 20000     # v1.4 翻译任务模型超时（最大 25 秒；主机 30 秒兜底）
```

> 音色不再写死 id：装了哪个声音插件、注册了哪些音色，桌面下拉框就显示哪些；
> 全局默认音色由 `dsh-voice-studio` 自己的配置决定。

## 依赖（都可选）

| 能力 | 依赖 |
|---|---|
| 说话 / 翻唱 | [dsh-voice-studio](https://github.com/Alvin070911/dsh-voice-studio)（模型权重自行放置） |
| 画图 | 画图插件（`dsh-image-gen`） |
| 听懂语音 | 本地 faster-whisper，跑一次 `node asr/setup.mjs` |
| 日历 / 提醒 / 早报 | 主机（日历数据与提醒调度）+ 本插件（AI 提示/回退）；不装插件时日历和本地提醒照常工作，只是大肥鱼不会在聊天里创建/查询/提醒 |

## 排查

- 日志：`%USERPROFILE%\.dsh\whale-chat-plugin.log`
- 插件 0.4.0（v1.4.0 起）：已安装到 desktop profile；覆盖安装后需重启 DSH Desktop。插件日志里会有 `已安装/翻译` 等新记录；安装脚本：`cd plugins/dsh-whale-chat-plugin && node install.mjs`
- 插件 0.5.0/0.5.1（v2.1.0 起）：新增自动发说说、对话 Markdown 保留、DeepSeek 状态帧等。桌面端启动时比较已安装版本与安装包内置版本（0.5.1）；旧版会在 AI 聊天顶部提示“DSH 插件需要更新（v旧 → v新）”，确认更新后需重启 DSH Desktop 生效。
- 「插件离线」：DSH 重启了没 / 插件装进 desktop profile 没 / `node install.mjs --status`
- AI 不回复：看日志里有没有 `收到 ai:… seq=…`；没有就是主机没推过来（检查 pluginOnline、SSE 事件流）
- 语音不响：先确认 `dsh-voice-studio` 已装且在 DSH 里注册了 `voice_studio` 工具（旧版 `dsh-dfy-voice` 注册 `dfy_voice`），
  再看日志「已接上声音插件：voice_studio」
