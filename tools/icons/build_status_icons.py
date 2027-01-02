#!/usr/bin/env python3
"""鲸聊 · DeepSeek 服务状态图标（自行设计，24×24 线性图标，线宽 1.8，圆头圆角）。

同一份路径同时生成：
  - 桌面 SVG 源文件：apps/desktop-ui/src/assets/deepseek-status/status-*.svg（入库，界面直接读取）
  - 安卓 VectorDrawable：apps/android-kotlin/app/src/main/res/drawable/ic_status_*.xml
运行：python tools/icons/build_status_icons.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from iconlib import circ, clean_d  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
DESKTOP_DIR = REPO / "apps" / "desktop-ui" / "src" / "assets" / "deepseek-status"
ANDROID_DIR = REPO / "apps" / "android-kotlin" / "app" / "src" / "main" / "res" / "drawable"
STROKE_WIDTH = 1.8

# (桌面文件名, 安卓 drawable 名, 标题, [(pathData, 仅描边), ...])
ICONS = [
    ("status-operational", "ic_status_operational", "DeepSeek 运行正常", [
        (circ(12, 12, 8.5), "s"),
        ("M8.2 12.3l2.6 2.6 5-5.4", "s"),
    ]),
    ("status-degraded", "ic_status_degraded", "DeepSeek 性能下降", [
        (circ(12, 12, 8.5), "s"),
        ("M12 7.6v5.2", "s"),
        ("M12 16.4h.01", "s"),
    ]),
    ("status-partial-outage", "ic_status_partial_outage", "DeepSeek 部分中断", [
        (circ(12, 12, 8.5), "s"),
        ("M8 12h8", "s"),
    ]),
    ("status-full-outage", "ic_status_full_outage", "DeepSeek 服务中断", [
        (circ(12, 12, 8.5), "s"),
        ("M9 9l6 6M15 9l-6 6", "s"),
    ]),
    ("status-maintenance", "ic_status_maintenance", "DeepSeek 维护中", [
        ("M14.3 5.2a4.5 4.5 0 0 0-5.6 5.6l-4.5 4.5a2 2 0 1 0 2.8 2.8l4.5-4.5a4.5 4.5 0 0 0 5.6-5.6l-2.7 2.7-2.3-.5-.5-2.3 2.7-2.7z", "s"),
    ]),
    ("status-unknown", "ic_status_unknown", "DeepSeek 状态未知", [
        (circ(12, 12, 8.5), "s"),
        ("M9.4 9a2.7 2.7 0 0 1 5.3.6c0 1.7-2.7 2-2.7 4", "s"),
        ("M12 16.8h.01", "s"),
    ]),
    ("status-refresh", "ic_status_refresh", "刷新 DeepSeek 服务状态", [
        ("M3.8 12a8.2 8.2 0 0 1 8.2-8.2c2.5 0 4.8 1.1 6.4 2.9L20.2 8.4", "s"),
        ("M20.2 4.2v4.2h-4.2", "s"),
        ("M20.2 12a8.2 8.2 0 0 1-8.2 8.2c-2.5 0-4.8-1.1-6.4-2.9L3.8 15.6", "s"),
        ("M3.8 19.8v-4.2h4.2", "s"),
    ]),
]


def svg_of(parts, title):
    out = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" '
        f'stroke="currentColor" stroke-width="{STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round" role="img">',
        f'  <title>{title}</title>',
    ]
    for d, _kind in parts:
        out.append(f'  <path d="{clean_d(d)}"/>')
    out.append("</svg>")
    return "\n".join(out) + "\n"


def vd_of(parts):
    out = [
        '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
        '    android:width="24dp" android:height="24dp"',
        '    android:viewportWidth="24" android:viewportHeight="24">',
    ]
    for d, _kind in parts:
        out.append(
            f'    <path android:pathData="{clean_d(d)}" android:strokeColor="#FF000000" '
            f'android:strokeWidth="{STROKE_WIDTH}" android:strokeLineCap="round" android:strokeLineJoin="round" />'
        )
    out.append("</vector>")
    return "\n".join(out) + "\n"


def main():
    DESKTOP_DIR.mkdir(parents=True, exist_ok=True)
    ANDROID_DIR.mkdir(parents=True, exist_ok=True)
    for name, drawable, title, parts in ICONS:
        (DESKTOP_DIR / f"{name}.svg").write_text(svg_of(parts, title), encoding="utf-8")
        (ANDROID_DIR / f"{drawable}.xml").write_text(vd_of(parts), encoding="utf-8")
    print(f"done: {len(ICONS)} status icons -> {DESKTOP_DIR} + {ANDROID_DIR}")


if __name__ == "__main__":
    main()
