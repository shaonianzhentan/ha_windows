# 摄像头卡片（desktop-camera-card）

一张**只管摄像头**的卡片。打开就开摄像头，关掉就停流，不掺和桌面远控。

传输和远控卡同一套逻辑：**先试 P2P 直连，打不通自动降级到 HA 中转**。

## 安装

1. 把 `desktop-camera-card.js` 丢进 HA 的 `config/www/`
2. 资源里加 `/local/desktop-camera-card.js`（类型：JavaScript 模块）
3. 加卡片：`type: custom:desktop-camera-card`

```yaml
type: custom:desktop-camera-card
entity_id: notify.desktop_xxxx    # 桌面端的 notify 实体（必填）
auto_start: false                 # true = 卡片加载就自动开
prefer: p2p                       # p2p（默认，失败自动降级）| relay（强制走 HA 中转）
title: 客厅摄像头                  # 可选，覆盖标题
ice_servers:                      # 可选，覆盖默认 STUN
  - urls: stun:stun.l.google.com:19302
```

## 行为

| 操作 | 结果 |
|---|---|
| 点「打开摄像头」 | 先建 WebRTC 会话（offer 带 `source: "camera"`），画面走 P2P 数据通道 |
| P2P 10s 无应答 / 15s 通道打不开 / 连接失败 / 通道断开 | 自动降级到中转：订阅 `desktop_stream_frame` + `screen.stream_start`（`camera,<viewerId>,0`）+ 每 3s keepalive，只降一次 |
| 点「关闭摄像头」 | P2P 发 `bye` 并关连接；中转发 `screen.stream_stop`，退订事件，画布清空 |
| 卡片从仪表盘消失 / 页面刷新 | 自动停流（不留后台推流） |
| 8 秒没收到帧 | 提示「无画面：检查摄像头是否被占用、桌面端是否在线」 |

顶部徽标显示当前通道：绿色「P2P 直连」/ 橙色「中转 · 低帧」。

画面来源是桌面端自己接的 USB 摄像头（`CameraFrameSource`，DirectShow），不是 HA 的 `camera` 实体。
需要桌面端那台机器上确实插着摄像头，且没有被别的程序（微信/会议软件）独占。

## 两条会话互不干扰

桌面端按会话 id 分别持有 WebRTC 会话，摄像头卡的 offer 里带 `source: "camera"`，
屏幕远控卡的 offer 带 `source: "screen"`，各自抓各自的源、各推各的画面：

- 摄像头 + 屏幕**同时 P2P**：完全独立，互不影响（这是默认路径）。
- 摄像头会话只推画面，不接受鼠标/键盘消息（摄像头卡本身也没有输入控件）。
- 摄像头设备在桌面端进程内**按会话共享**（引用计数）：手机和平板同时看同一个摄像头不会抢设备，最后一个查看者退出时才关设备。

## 中转也按通道拆开了

桌面端的中转不再是「一个抓图循环 + 一个全局源」，而是按 `(来源, 显示器)` 分通道：
`camera:0`、`screen:0`、`screen:1` 各自一个循环、各自的观众表和帧率/画质档位。

所以就算屏幕卡和摄像头卡**都降级到中转**，也是两条独立的通道，谁也不抢谁。
代价是两路同时中转时抓图和编码翻倍（CPU 上去一点，带宽加总）。

例外只有一条：别让两台设备**同时**看同一个摄像头、一台走 P2P 一台走中转——摄像头设备会被两套管道抢占
（P2P 用的是进程内共享设备，中转用的是该通道自己的 `CameraFrameSource`）。

## 帧头

P2P 二进制帧头 8 字节：`[0]=0x01` / `[1..2]=宽` / `[3..4]=高` / `[5]=屏号` / `[6]=来源（0=屏幕 1=摄像头）` / `[7]=安全桌面标记`，之后是 JPEG。
摄像头帧的屏号恒为 0，卡片按第 6 字节校验来源，串了就直接丢。

## 其它

- 摄像头没有锁屏能力（Winlogon 只能由 SYSTEM 代理抓屏幕），锁屏画面只对屏幕远控有效。
- 分辨率/码率由桌面端决定（P2P 降到 1600 宽、JPEG 60；中转走自适应 WebP），卡片只负责显示。
