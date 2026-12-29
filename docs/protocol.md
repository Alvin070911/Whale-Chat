# 鲸聊线上协议 v1

> 主要实现：`packages/protocol-ts`（主机 + 桌面）；`apps/android-kotlin` 里有一份等价的 Kotlin 实现，
> 两端用同一组黄金向量做逐字节校验。`packages/protocol`（Dart）是旧 Flutter 端的遗留实现，仅作对照。
> 改协议先改这份文档，再改 TS / Kotlin 两份代码和单测。

## 1. 传输

| 通道 | 端口 | 内容 |
|---|---|---|
| WebSocket | 47800 | JSON 控制帧 + 二进制媒体分片 |
| HTTP | 47801 | 媒体上传 `POST /upload`、下载 `GET /media/<id>` |
| HTTP（本机） | 47802 | 桌面界面 / DSH 插件用的本地 API，仅绑 `127.0.0.1` |

## 2. 控制帧

```json
{"v": 1, "type": "msg", "id": "f-1", "body": { }}
```

`v` 为协议版本（当前 **1**，不兼容改动才 +1）；`id` 可选，用于回执关联；`body` 是该类型自己的字段。

| type | 方向 | body |
|---|---|---|
| `hello` | 手机 → PC | `deviceId, deviceName, platform, appVersion, since` |
| `welcome` | PC → 手机 | `serverName, cursor, paired` |
| `pair.request` | 手机 → PC | `token, deviceName, devicePublicKey` |
| `pair.ok` | PC → 手机 | `deviceId, serverPublicKey, pairedAt` |
| `msg` | 双向 | 一条完整消息（见下） |
| `ack` | 双向 | `messageId, status`（`delivered` / `read`） |
| `typing` | 双向 | `chatId, typing` |
| `sync.req` / `sync.res` | 双向 | 增量同步（`after` / `messages, cursor, hasMore`） |
| `conversations` | PC → 手机 | 会话列表（含 AI 会话） |
| `conversation.create` / `conversation.created` | 双向 | 新建 AI 会话 |
| `space` | 双向 | 空间（说说 / 相册 / 留言）的 op + payload |
| `deco` | 双向 | 装扮的 set / get / catalog |
| `calendar` | 双向 | 日历 / 任务 / 提醒的 op + payload（见第 7 节） |
| `ping` / `pong` | 双向 | 空 |
| `error` | 双向 | `code, message` |

> 早期版本还有 `call` 帧（通话信令），1.0 产品已移除通话入口；主机仍按未知帧/兼容帧处理，不再使用。

## 3. 消息

```json
{
  "id": "m-1",
  "chatId": "chat",
  "sender": "mobile",
  "ts": 1763000000000,
  "seq": 7,
  "replyTo": null,
  "status": "sent",
  "type": "text",
  "payload": {"text": "你好"}
}
```

- `chatId`：`chat` 是电脑 ↔ 手机的主对话；`ai:xxxx` 是 AI 会话
- `seq`：**主机统一分配**，全局单调递增；手机靠它增量同步、去重、排序
- `status`：`sending → sent → delivered → read`，失败为 `failed`
- `sender`：`pc` / `mobile` / `dsh`（AI 回复标 `dsh`）
- `type` 与 `payload` 一一对应，解码时交叉校验，不一致直接拒绝

| type | payload |
|---|---|
| `text` | `text` |
| `image` | `mediaId, width?, height?, size?, mimeType?, caption?` |
| `video` | `mediaId, durationMs, width?, height?, size?, mimeType?, thumbMediaId?` |
| `voice` | `mediaId, durationMs?, size?, mimeType, name?` |
| `file` | `mediaId, name, size, mimeType` |
| `sticker` | `mediaId, stickerId?, name?` |
| `system` | `text, code?` |

## 4. 二进制分片

```text
[magic 0x57:1][headerLen:2 BE][header:utf8 JSON][data]
header = {"t":"<transferId>","i":<index>,"n":<total>}
```

- 单片数据上限 64 KiB，单次传输上限 512 MiB
- 乱序可拼、重复分片直接忽略
- 媒体本身不进 WebSocket：消息里只放 `mediaId`，文件走 47801 HTTP

## 5. 配对与加密

1. PC 生成 X25519 密钥对，展示二维码：`whale://pair?host=<ip>&port=47800&token=<一次性>&fp=<指纹>`
2. 手机扫码 → 连 WS → 发 `pair.request`（token + 自己的公钥）
3. PC 校验 token（一次性、5 分钟过期）→ 存对端公钥 → 回 `pair.ok`，双方各自推导共享密钥
4. 之后所有帧用 AES-256-GCM 封装；未配对设备直接断开
5. 私钥：Windows 用 DPAPI，Android 用 Keystore；**多台手机各持一份密钥，删一台不影响别的**

## 6. 离线与同步

- PC 存全量并维护 `seq`；手机存最近历史
- 手机连上先发 `hello.since = 本机最大 seq`，PC 回 `welcome.cursor`；落后就 `sync.req` 分页补齐
- 媒体不随同步下发，聊天页按需 HTTP 拉取

## 7. 日历同步（`calendar` 帧）

帧形状与 `space` / `deco` 相同：`{"v":1,"type":"calendar","body":{"op":"…","payload":{…}}}`，走现有加密通道；不兼容改动才升协议版本，所以 v1 保持不变。

| op | 方向 | payload | 说明 |
|---|---|---|---|
| `get` | 手机 → PC | `{from, to}` | 请求日期区间（含首尾）；PC 回 `state` |
| `save` | 手机 → PC | `{id?, scope?, kind, title, note?, date?, startTime?, endTime?, remindBefore?, repeat?}` | 无 `id` 新建（author=mobile）；有 `id` 编辑（`scope=single|future`） |
| `complete` | 手机 → PC | `{id, done?}` | 标完成/取消完成（只影响这一条 occurrence） |
| `snooze` | 手机 → PC | `{id, minutes}` | 稍后提醒 |
| `delete` | 手机 → PC | `{id, scope?}` | 删除；`scope=single|future` |
| `state` | PC → 手机 | `{from, to, items, undated, diaries}` | 请求区间的日历条目、无日期待办、只读日记 |
| `refresh` | PC → 手机 | `{}` | 数据变了，手机重新发 `calendar.get` 拉当前范围 |
| `saved` | PC → 手机 | `{ok, id?, item?}` | 写操作成功 |
| `error` | PC → 手机 | `{message}` | 写操作失败（校验/不存在等） |

- `items` / `undated` 字段与 REST `/calendar` 完全一致（`CalendarItem`，见 `docs/日历.md` / `docs/插件端口.md`）；`diaries` 是 `DiaryRow` 数组。
- 写操作成功后 PC 向所有已连接手机广播 `refresh`；手机收到后重发自己的 `calendar.get`。
- `get` 的 `state` 只回给发起请求的那台设备，避免多台手机互相覆盖范围。
- 手机收到 `welcome` 后自己发一次 `calendar.get`；主机不主动推初始状态。
