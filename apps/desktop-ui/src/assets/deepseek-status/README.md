# DeepSeek 服务状态图标（v2.1.0）

本目录的 SVG 是 `status-*.svg` 的**源文件**，与 Android `res/drawable/ic_status_*.xml` 共用同一份路径；
由 `tools/icons/build_status_icons.py` 生成（改几何请改脚本后运行，再提交两端的生成物）。

| SVG（桌面） | Android drawable | 语义 |
|---|---|---|
| `status-operational.svg` | `ic_status_operational.xml` | 运行正常（圆 + 对勾） |
| `status-degraded.svg` | `ic_status_degraded.xml` | 性能下降（圆 + 感叹号） |
| `status-partial-outage.svg` | `ic_status_partial_outage.xml` | 部分中断（圆 + 减号） |
| `status-full-outage.svg` | `ic_status_full_outage.xml` | 服务中断（圆 + 叉） |
| `status-maintenance.svg` | `ic_status_maintenance.xml` | 维护中（扳手） |
| `status-unknown.svg` | `ic_status_unknown.xml` | 状态未知（圆 + 问号） |
| `status-refresh.svg` | `ic_status_refresh.xml` | 手动刷新（环形箭头） |

- 画布 24×24、线宽 1.8、圆头圆角、单色 `currentColor`（Android 由 `Icon(tint = …)` 着色），不用 Emoji。
- 桌面 `src/components/DeepSeekStatus.tsx` 以 `?raw` 内联渲染，继承状态语义色；Android 在 `ui/DeepSeekStatusUi.kt` 里按状态选 `R.drawable.ic_status_*`。
