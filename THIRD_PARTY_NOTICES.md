# 第三方组件与数据许可说明

鲸聊 WhaleChat 的**原创部分**（桌面端、主机服务、Android 客户端、DSH 插件的代码，以及本项目原创文档、美术与文案）采用 **Apache License 2.0**，见 [LICENSE](LICENSE)，署名 **Alvin070911**（<https://github.com/Alvin070911>）。

本项目使用或分发的**第三方组件、依赖与数据**不适用上述许可，仍适用其各自的原许可。下表列出主要直接依赖与随项目分发的数据；传递依赖的许可见各自安装包内的 `node_modules/*/LICENSE` 或 Maven/Gradle 依赖包内许可文件。

## 随项目分发的数据与计算库

| 组件 / 数据 | 版本 / 位置 | 许可 | 来源 | 许可文件 |
|---|---|---|---|---|
| **holiday-cn** 法定节假日与调休 JSON | 内置 2024–2027，`apps/host-node/assets/calendar/holidays-YYYY.json`；运行时可自动更新 | MIT | <https://github.com/NateScarlet/holiday-cn>（据国务院办公厅公告整理） | [apps/host-node/assets/calendar/LICENSE-holiday-cn](apps/host-node/assets/calendar/LICENSE-holiday-cn) |
| **chinese-days** 农历 / 传统节日 / 二十四节气 | 2.0.0；主机依赖（`chinese-days`） | MIT | <https://github.com/vsme/chinese-days>（Copyright © 2024 Yawei sun） | [apps/host-node/assets/calendar/LICENSE-chinese-days](apps/host-node/assets/calendar/LICENSE-chinese-days)（随包复制；依赖目录 `node_modules/chinese-days/LICENSE`） |

## 桌面端 / 主机 / 构建工具

| 组件 | 版本 | 许可 | 说明 / 许可文件 |
|---|---|---|---|
| Electron | 45.3.2 | MIT | 桌面运行时；`node_modules/electron/LICENSE`（安装包内 `LICENSE`） |
| React / React DOM | 18.3.1 | MIT | 界面；`node_modules/react/LICENSE`、`node_modules/react-dom/LICENSE` |
| qrcode | 1.5.4 | MIT | 配对二维码；`node_modules/qrcode/LICENSE` |
| ws | 8.23.0 | MIT | 主机 WebSocket；`node_modules/ws/LICENSE` |
| selfsigned | 5.5.0；`apps/host-node` 直接依赖 | MIT | 生成主机自签名 TLS 证书；<https://github.com/jfromaniello/selfsigned>；代码随主机 `host.mjs` bundle，传递依赖版本与许可见根 `package-lock.json` |
| chinese-days | 2.0.0 | MIT | 同上（主机打包） |
| esbuild | 0.24.2 | MIT | 构建工具；`node_modules/esbuild/LICENSE.md` |
| Vite | 5.4.21 | MIT | 界面构建；`node_modules/vite/LICENSE.md` |
| TypeScript | 5.9.3 | Apache-2.0 | 类型检查 / 构建；`node_modules/typescript/LICENSE.txt` |
| Vitest | 2.1.9 | MIT | 测试；`node_modules/vitest/LICENSE.md` |

## Android 客户端

| 组件 | 版本 | 许可 | 说明 |
|---|---|---|---|
| Kotlin / kotlinx.coroutines / kotlinx.serialization | 2.4.20 / 1.10.2 / 1.13.0 | Apache-2.0 | 语言与协程、序列化 |
| AndroidX / Jetpack Compose / Material3 / Lifecycle / Activity / Media3 / CameraX | 以 `apps/android-kotlin/app/build.gradle.kts` 为准 | Apache-2.0 | Android 界面、生命周期、视频压缩/播放、相机扫码 |
| OkHttp | 4.12.0 | Apache-2.0 | HTTP / WebSocket 客户端 |
| Coil | 2.7.0 | Apache-2.0 | 图片加载 |
| ZXing core / zxing-android-embedded | 3.5.3 / 4.3.0 | Apache-2.0 | 二维码 |
| WebRTC SDK (`io.github.webrtc-sdk:android`) | 144.7559.15 | BSD-3-Clause（WebRTC 项目；以依赖包内许可为准） | 视频通话/采集相关能力 |
| JUnit | 4.13.2 | EPL-1.0 | 仅单元测试（不随 APK 分发） |

## DSH 插件

| 组件 | 版本 | 许可 | 说明 |
|---|---|---|---|
| `@deepseek-ai/cordis`（peer 依赖） | peer `^4.0.1` | 以 DeepSeek Harness 项目及其依赖包内许可为准 | 插件运行在用户自行安装的 DSH Desktop 中，不随本项目安装包分发 |
| DSH 本体 / dsh-voice-studio 等 | — | 各自项目许可 | 由用户另行安装，不随本项目分发 |

## 说明

- 声音模型与音色（RVC / GPT-SoVITS 权重等）不随本项目分发；使用与再分发时请遵守各模型卡的许可。
- 第三方组件的版权归各自作者所有；本项目的 Apache License 2.0 许可不改变、也不替代这些第三方许可。
- 如果你再分发本项目或修改版，请同时保留本说明与相关第三方许可文件。
- 本说明为便于查阅的汇总，不构成法律意见；如与第三方许可原文有不一致之处，以各第三方许可原文为准。
