# 内置日历节假日数据

本目录的 `holidays-YYYY.json` 内置了 **2024–2027** 年中国大陆法定节假日与调休安排，作为离线兜底与首次启动的初始数据。

## 来源与许可

- 数据来自 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)（MIT License，见同目录 [`LICENSE-holiday-cn`](./LICENSE-holiday-cn)），依据国务院办公厅每年发布的节假日安排整理。
- 原始文件：
  - 2024: <https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2024.json>
  - 2025: <https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2025.json>
  - 2026: <https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2026.json>
  - 2027: <https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2027.json>
- 农历、传统节日与 24 节气由 npm 依赖 [chinese-days](https://github.com/vsme/chinese-days)（MIT License）计算；常见公历节日（含母亲节、父亲节、感恩节）在 `apps/host-node/src/calendar-days.ts` 中自建。
- 仅下载/内置公开的节假日安排数据，不上传聊天内容或任何用户数据。

## 文件格式（holiday-cn 原始 schema）

```json
{
  "year": 2027,
  "papers": ["https://www.gov.cn/..."],
  "days": [
    { "name": "春节", "date": "2027-02-05", "isOffDay": true },
    { "name": "春节", "date": "2027-01-31", "isOffDay": false }
  ]
}
```

- `isOffDay: true` → 法定节假日放假（`holiday: 'rest'`）；`isOffDay: false` → 调休上班（`holiday: 'work'`）。
- 内置文件保持 holiday-cn 原始内容（仅去掉 BOM、统一为 LF 换行）。

## 运行时自动更新

- `apps/host-node/src/calendar-days.ts` 在启动后及每天检查**当前年与下一年**，依次请求：
  1. `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/{year}.json`
  2. 失败时回退 `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json`
- 响应会严格校验 schema（year、papers、days、日期合法且属于该年、isOffDay 布尔、日期不重复、days 非空）后，合并写入数据目录的 `calendar-holidays-cache.json`（先写临时文件再 rename）。
- 校验或网络失败时保留旧缓存 / 内置数据，只记录 `lastError`；不会用坏数据覆盖旧数据。
- 可用环境变量 `WHALE_CALENDAR_DIR` 覆盖内置数据目录（默认自动解析本目录）。

## 手工更新内置数据

每年国务院公布新一年安排后，可下载对应 `{year}.json` 保存为 `holidays-{year}.json` 覆盖/新增到本目录（或等待运行时自动更新）。
