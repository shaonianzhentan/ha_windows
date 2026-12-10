# 实时画面查看卡片（屏幕 / 摄像头）

将本机**屏幕**或**摄像头**画面实时推送到 Home Assistant 的自定义卡片查看。
Home Assistant 仅作为**事件中继**（事件总线），**不创建实体、不落盘**；画面经
`desktop_stream_frame` 事件广播给所有打开面板的前端。支持多台电脑（每台一个设备）、
多个前端同时观看。

> 卡片文件：同目录 `desktop-stream-card.js`

## 工作机制
- 卡片「打开」→ 调用 `notify.send_message` 发送控制命令 → 本机启动截屏/取帧循环。
- 本机把帧缩放/JPEG 编码为 base64，通过**已认证的 WebSocket**（mobile_app 的 `webhook/handle` 命令）
  触发 `fire_event`，HA 仅中转、不存储。
- 卡片订阅 `desktop_stream_frame` 事件，把 base64 画到 `<canvas>`。
- 帧大小/画质/帧率**按上行网速自适应**（默认 640×360 @3fps，带宽好时自动升到约 8–10fps、更高分辨率）。

## 控制命令
```yaml
# 开始（屏幕，默认）
message: "screen.stream_start", title: "screen,任意唯一ID"

# 停止
message: "screen.stream_stop", title: "同上ID"

# 心跳保活（卡片每 3 秒发一次，防止未点停止直接关页面导致流不停止）
message: "screen.stream_keepalive", title: "screen,同上ID"
```
多观众引用计数：仅当所有观众都停止/心跳超时，本机才真正停止截屏，并补发一次空帧清空画面。

## 卡片安装
1. 把本目录的 `desktop-stream-card.js` 复制到 HA 配置目录的 `www/community/desktop-stream-card/desktop-stream-card.js`。
2. 配置 → 前端 → 资源（Resources）中新增：
   - URL：`/local/community/desktop-stream-card/desktop-stream-card.js`
   - 类型：`模块`（JavaScript Module）
3. 在仪表盘中添加「手动卡片」，类型填 `custom:desktop-stream-card`。
4. 也可在卡片选择器中直接搜索「桌面实时流卡片」，支持图形化配置。

## 卡片配置
```yaml
type: custom:desktop-stream-card
entity_id: notify.send_message  # 必填：选择 notify 实体
source: screen           # 必填：screen / camera
```
- **通知实体**：在配置界面中通过下拉选择 notify 实体
- **来源切换**：在配置中选择屏幕或摄像头
- 卡片底部显示当前源、分辨率、帧率与估算码率

## 避免存储膨胀（推荐）
事件本身不被 recorder 持久化；如需 100% 保险，可在 `configuration.yaml` 排除：
```yaml
recorder:
  exclude:
    event_types:
      - desktop_stream_frame
```

## 摄像头说明
- 复用项目已有的 AForge 能力，**无新增依赖**。
- 同一台摄像头同一时刻只能被一个采集源占用：若本机正在使用本地摄像头预览
  （`videoSourcePlayer`），流式取帧可能冲突，建议查看时避免同时开启本地摄像头预览。

## 注意事项
- 本机应用需保持运行并已连接 HA（WebSocket 已认证）。
- 外网/Nabu Casa 部署同样可用：HA 无需能访问这台 PC，画面由本机主动经 WebSocket 推给 HA 中转。
- 控制命令通过 title 识别，与普通通知互不干扰。
