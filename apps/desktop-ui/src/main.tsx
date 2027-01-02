import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installSpringVars } from "./spring";
import "./styles.css";
// 后加的样式必须排在 styles.css 之后，否则会被基础规则盖掉
import "./styles/extra.css";
import "./styles/motion.css";
import "./styles/deco.css";
// 日历页/提醒弹窗/设置日历 tab 的样式（最后引入，覆盖基础规则）
import "./styles/calendar.css";
// 链接卡片（v1.3.0）：必须在气泡图片规则之后，覆盖 .bubble img
import "./styles/link-cards.css";
// DeepSeek 服务状态徽标 / 公告框（v2.1.0）：最后引入，避免被基础 pill / banner 规则盖掉
import "./styles/status.css";
import { installMotion } from "./motion";

// 弹簧曲线变量要在任何动画之前就位，否则 transition 用 var() 会失效
installSpringVars();
// 3.5.1：系统「减少动态效果」偏好要在首帧之前就落到 <html data-reduced-motion> 上
installMotion();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);