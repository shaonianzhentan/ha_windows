# 遥控器卡片（desktop-remote-card）—— 无线键鼠

**没有画面，只有输入**：一块触摸板 + 鼠标键 + 滚轮 + 方向键 + 键盘。
典型场景：电脑接在电视上，人在沙发上拿手机/平板当无线键鼠，去操作那台电脑。

## 安装

1. `desktop-remote-card.js` → `config/www/`
2. 资源加 `/local/desktop-remote-card.js`（JavaScript 模块）
3. 加卡片：`type: custom:desktop-remote-card`

```yaml
type: custom:desktop-remote-card
entity_id: notify.desktop_xxxx    # 桌面端的 notify 实体（必填）
speed: 2                          # 灵敏度：手指 1px → 指针 2px（默认 2）
title: 电视电脑                    # 可选
start_enabled: true               # 加载后触摸板直接可用（默认 true）
```

## 为什么没有画面也能用

触摸板走的是**相对移动**（`mouse.move_relative,<dx>,<dy>`，按像素给位移），
不需要知道目标机的分辨率，所以不必先拉一路画面。代价是没有视觉反馈，
好处是零带宽、零握手、点一下就能用。

## 手势（照抄笔记本触摸板 / 微软远程桌面触控板）

| 操作 | 效果 |
|---|---|
| 单指滑动 | 移动指针（相对位移，带灵敏度换算） |
| 单指轻点（<260ms，位移<12px） | 左键单击 |
| 长按 480ms 后滑动 | 按住左键拖拽（`mouse.down` → 移动 → `mouse.up`） |
| 双指轻点 | 右键单击 |
| 双指上下滑 | 滚轮（每 26px 一格） |
| 双指中有一根先抬 | 取消双指轻点判定，也不会误发左键 |
| PC 鼠标（pointerType=mouse） | 移动用 `movementX/Y` 直通成相对位移，左右键点一下即发送，滚轮直通 |

「精调」按钮把灵敏度乘 0.35，点小按钮（电视上的播放/暂停）时用。
「遥控中 / 已停用」按钮只是本地开关：停用后触摸板变灰、不发任何命令，防止滑仪表盘误点。

## 按键

- 鼠标行：左键 / 中键 / 右键 / 滚轮↓ / 滚轮↑
- 遥控行：切窗口（`alt,tab`）/ ↑ / 返回（`esc`）/ ← / 确定（`enter`）/ → / 主页（`win`）/ ↓ / Tab
- 键盘面板：文本框（整段文字，含中文，回车分成「打字 + Enter」）、退格 / Del / 复制 / 粘贴 / 空格

文本走 `keyboard.type`（桌面端逐字符 Unicode 注入），中文、标点、emoji 都能进。
输入法组合期间（拼音还没上屏）不会发送，上屏后整段发一次。

## 通道

全部走 `notify.send_message`：**message = 命令名，title = 参数**（桌面端 `CommandService` 的既有约定）。

| 命令 | 参数 |
|---|---|
| `mouse.move_relative` | `dx,dy` |
| `mouse.click_left` / `_middle` / `_right` | 空（点在当前指针位置） |
| `mouse.down` / `mouse.up` | `left` / `middle` / `right` |
| `mouse.scroll` | `±1`（正=上滚） |
| `keyboard.key` | `enter` `esc` `tab` `back` `del` `space` `left` `right` `up` `down` `win` `f1`~`f12` |
| `keyboard.hotkey` | `ctrl,c` 这类组合 |
| `keyboard.type` | 任意文本 |

不需要管理员令牌（`notify` 服务普通账号即可），也不需要建立 WebRTC 会话。

## 延迟与限制

1. **每条命令一次服务调用往返**：移动被压到 70ms 一次（约 14 次/秒），指针是一格一格挪的，
   不像本机鼠标那么顺滑；点击、按键基本没有可感知延迟。局域网内 HA 响应快，体感够用。
2. **没有画面**，一切靠目标机自己显示。所以它适合「电脑接电视、屏幕就在眼前」的场景，
   不适合盲操作。
3. 需要桌面端在线（同设备任一实体 2 分钟内更新过），离线时卡片底部会提示「命令可能不会执行」。
4. 滚轮命令在 2026-11-21 之前是假的（桌面端拿光标上下移动冒充），本次已改成真正的
   `MOUSEEVENTF_WHEEL`。
