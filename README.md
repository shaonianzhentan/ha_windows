# HomeAssistant桌面助手

在 Home Assistant 里遥控一台 Windows 电脑：鼠标、键盘、屏幕、锁屏、音量、电源、应用、媒体、语音、剪贴板。

[![hacs_badge](https://img.shields.io/badge/Home-Assistant-%23049cdb)](https://www.home-assistant.io/)
[![hacs_badge](https://img.shields.io/badge/HACS-Custom-41BDF5.svg)](https://github.com/hacs/integration)
![visit](https://visitor-badge.laobi.icu/badge?page_id=shaonianzhentan.ha_windows&left_text=visit)

> 需要配套的 Windows 桌面端（HomeAssistantDesktop）。桌面端本身是一个标准 mobile_app 设备，
> 传感器、通知实体、命令接收、事件上行都由它负责；本集成不新增任何服务，只提供
> 「侧栏遥控面板 + 命令按钮 + 在线传感器」这三样，命令直接走桌面端自己的 notify 实体。

## 它做什么 / 不做什么

**做**：自动生成一个侧栏遥控面板、一台设备 12 个命令按钮、一个在线传感器，并把「设备在不在线」显式化，让面板和自动化能提前拦住发不出去的命令。

**不做**：不接入设备、不注册传感器、不建自己的媒体播放器/相机实体、**也不注册任何 ha_windows 服务**。那些能力桌面端自己已经在 HA 里注册好了，重复建只会撞名；命令一律用 HA 原生的 `notify.send_message` 发。

## 安装

1. HACS → 自定义仓库 → 添加本仓库，类别选「集成」，安装后重启
2. 或者手动把 `custom_components/ha_windows` 拷到 HA 的 `config/custom_components/`
3. 重启后在「设置 → 设备与服务 → 添加集成」里搜 `ha_windows`

## 添加设备

一个条目 = 一台电脑：

1. 先在 Windows 上启动桌面端并完成 HA 注册（HA 里会出现一台设备 + `notify.mobile_app_xxx` 实体）
2. 添加集成时**选设备**（列表按 mobile_app 过滤），通知实体会自动配对；一台设备有多个时才需要手动选
3. 提交即完成——不需要填地址、令牌、设备 ID

添加完会自动出现：

- 侧栏「**Windows 遥控**」：触摸板 + 鼠标键 + 方向键 + 常用操作，一台电脑一张页签
- 设备下的 12 个按钮：锁屏 / 解锁 / 熄屏 / 亮屏 / 静音 / 播放暂停 / 上一曲 / 下一曲 / 休眠 / 重启 / 关机 / 上报锁屏状态
- 一个「在线」二进制传感器（`device_class: connectivity`）

设备改名或重新注册后 `notify` 实体 ID 会变，在集成的「选项」里改一下即可。

## 在线判定

HA 的 `notify` 对离线设备**照样返回成功**，消息会静默丢失。所以本集成自己判在线：

> 该设备下任意实体在最近 3 分钟内更新过 → 在线

离线时：面板全部禁用并显示最后在线时间，按钮点了直接报错，不会假装发送成功。自动化里可以用「在线」传感器做前置条件：

```yaml
condition:
  - condition: state
    entity_id: binary_sensor.gong_si_dian_nao_zai_xian
    state: "on"
```

## 怎么发命令

没有自定义服务，直接用 HA 原生的 `notify.send_message`：`message` 是命令名，`title` 是参数（逗号分隔），目标填该设备配对的 notify 实体。

```yaml
- service: notify.send_message
  target:
    entity_id: notify.mobile_app_gong_si_dian_nao
  data:
    message: keyboard.type
    title: "你好，世界"
```

常用命令（完整 44 条见桌面端的 `docs/commands.md`）：

| 组 | 命令（message） | 参数（title） |
| --- | --- | --- |
| 鼠标 | `mouse.move` / `mouse.move_relative` | `x,y` / `dx,dy` |
| 鼠标 | `mouse.click_left` `mouse.click_right` `mouse.click_middle` | 可带 `x,y`，空则点当前位置 |
| 鼠标 | `mouse.scroll` | 格数，正数向上 |
| 键盘 | `keyboard.type` | 直接给文本 |
| 键盘 | `keyboard.key` | `enter` `esc` `tab` `win` `up` `down` `left` `right` |
| 键盘 | `keyboard.hotkey` | `ctrl,alt,delete` 这样用逗号连 |
| 屏幕 | `screen.off` `screen.on` `screen.lock` `screen.windows_lock` | 无 |
| 锁屏 | `lock.lock` `lock.unlock` `lock.status` | 无；`lock.set_password` 参数就是新密码 |
| 音量 | `audio.volume_set` | 0–100；另有 `audio.volume_up` `audio.volume_down` `audio.mute`（`true`/`false`） |
| 电源 | `system.sleep` `system.restart` `system.shutdown` | 无 |
| 应用 | `app.launch` / `app.open_url` / `app.window_focus` | 路径 / 网址 / 窗口标题 |
| 媒体 | `media.play_pause` `media.next` `media.prev` | 无 |
| 语音 | `tts.speak` / `tts.stop` | 要念的文本 / 无 |
| 剪贴板 | `clipboard.set` | 要写入的文本 |

面板和按钮内部就是这么发的，等价于你在自动化里手写一条 `notify.send_message`。

## 尚未支持（需要客户端配合）

这些命令桌面端有，但结果**回不到 HA**，所以本版不暴露，避免"能调但没结果"：

- 截屏出图（客户端发的 `screenshot_result` 不是 mobile_app 合法类型，图会被 HA 丢弃）
- 屏幕分辨率、系统信息、鼠标坐标、窗口列表、剪贴板读取

等客户端把回传统一到 `fire_event` 后再补。

## 版本

当前 `2026.12.10.5`，对应桌面端 1.4.x 的命令集（`HomeAssistantDesktop/docs/commands.md`）。

## 如果这个项目对你有帮助，请我喝杯<del style="font-size: 14px;">咖啡</del>奶茶吧😘
|支付宝|微信|
|---|---|
<img src="https://github.com/shaonianzhentan/image/raw/main/ha_wechat/pay_alipay.png" align="left" height="160" alt="支付宝" title="支付宝">  |  <img src="https://github.com/shaonianzhentan/image/raw/main/ha_wechat/pay_wechat.png" align="left" height="160" alt="微信支付" title="微信">