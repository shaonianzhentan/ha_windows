# HomeAssistant桌面助手

在 Home Assistant 里遥控一台 Windows 电脑：鼠标、键盘、屏幕、锁屏、音量、电源、应用、媒体、语音、剪贴板。

[![hacs_badge](https://img.shields.io/badge/Home-Assistant-%23049cdb)](https://www.home-assistant.io/)
[![hacs_badge](https://img.shields.io/badge/HACS-Custom-41BDF5.svg)](https://github.com/hacs/integration)
![visit](https://visitor-badge.laobi.icu/badge?page_id=shaonianzhentan.ha_windows&left_text=visit)

> 需要配套的 Windows 桌面端（HomeAssistantDesktop）。桌面端本身是一个标准 mobile_app 设备，
> 传感器、通知实体、命令接收、事件上行都由它负责；本集成不新增任何服务，只提供
> 「五张前端卡片托管 + 命令按钮 + 在线传感器」，卡片和按钮都直接走桌面端自己的 notify 实体。

## 它做什么 / 不做什么

**做**：托管客户端与 TV 端的五张卡片（随集成发布、自动注册资源）、一台设备 12 个命令按钮、一个在线传感器，并把「设备在不在线」显式化，让自动化能提前拦住发不出去的命令。

**不做**：不接入设备、不注册传感器、不建相机实体、**也不注册任何 ha_windows 服务**、**不自己造遥控界面**。遥控界面的唯一出处就是那五张卡片，本集成只负责把它们的 js 托管好，用户不需要手动拷 `config/www`、也不需要去「资源」里加一条。命令一律用 HA 原生的 `notify.send_message` 发。

## 安装

1. HACS → 自定义仓库 → 添加本仓库，类别选「集成」，安装后重启
2. 或者手动把 `custom_components/ha_windows` 拷到 HA 的 `config/custom_components/`
3. 重启后在「设置 → 设备与服务 → 添加集成」里搜 `ha_windows`

图标和 logo 放在 `custom_components/ha_windows/brand/`（`icon.png` 256、`icon@2x.png` 512、`logo.png` 1024×256、`logo@2x.png` 2048×512），这是 HA 2026.3 起支持的自定义集成本地图路径，不再往仓库根放旧式图标。注意 brand 只在 HA 启动时扫描，换图后必须重启 HA，重载集成不生效。

## 添加设备

一个条目 = 一台电脑：

1. 先在 Windows 上启动桌面端并完成 HA 注册（HA 里会出现一台设备 + `notify.mobile_app_xxx` 实体）
2. 添加集成时**只选设备**（列表按 mobile_app 过滤），不用选实体、不用填地址或令牌
3. 提交即完成。命令入口（`notify` 实体）是**运行时按设备实时查找**的，不写进条目

添加完会自动出现：

- **五张卡片的前端资源**（`/ha_windows/desktop-*.js`、`/ha_windows/tv-remote-card.js`），仪表盘里直接 `type: custom:desktop-rtc-card` 就能用，见下一节
- 1 个媒体播放器：`media_player.*_mei_ti`——音量、当前活动窗口标题、屏幕锁开关都在一张卡上
- 3 个控制实体：音量数字实体、屏幕锁开关、显示器开关
- 设备下的 12 个按钮：锁屏 / 解锁 / 锁定系统 / 熄屏 / 亮屏 / 静音 / 播放暂停 / 上一曲 / 下一曲 / 休眠 / 重启 / 关机
- 一个「在线」二进制传感器（`device_class: connectivity`）

**设备改名、实体 ID 变化、桌面端重装后重新注册**，都不需要回来改配置：条目只记 `device_id`，每次发命令时现查该设备下的 `notify` 实体（优先 `mobile_app` 平台）。当前用的实体可以在在线传感器的 `notify_entity` 属性里看到。

唯一需要重配的情况是设备本身被删了再重建——那时 `device_id` 变了，删掉旧条目重新添加一次即可。

## 控制实体

控制实体不另起一套状态，状态就是从桌面端已有的传感器上读来的，所以仪表盘上拖滑条、点开关，看到的值和桌面端真实状态一致：

| 实体 | 状态来源（桌面端传感器） | 写操作（命令） |
| --- | --- | --- |
| `media_player.*_mei_ti` 媒体 | 音量 + 活动窗口 + 屏幕锁合成 | `audio.volume_set` / `volume_up/down`、`screen.lock` / `screen.unlock` |
| `number.*_yin_liang` 音量 0–100 | `系统音量`（`desktop_audio`）的 state | `audio.volume_set` |
| `switch.*_ping_mu_suo` 屏幕锁（应用层） | `会话状态` 属性 `is_custom_locked`（自绘全屏遮盖） | `screen.lock` / `screen.unlock` |
| `switch.*_xian_shi_qi` 显示器 | `显示器`（`desktop_display`）== `on` | `screen.on` / `screen.off` |

**屏幕锁开关的属性**（只透传设备上报的值，插件不自己存）：`locked` = `is_custom_locked`、`system_locked` = `is_locked`、`lock_reason` = `custom_lock_reason`。因为是轮询上报，锁屏后属性最长滞后约一分钟。媒体播放器上同样带这三个属性。

**媒体播放器映射关系**：`volume_level` = 系统音量 ÷ 100，`media_title` = 当前活动窗口标题（屏幕锁生效时为空），开关（`turn_on` / `turn_off`）= 屏幕锁的解除/上锁；状态 `off`（屏幕锁生效）/ `on`（其余）。状态用 `on` 而不是 `playing`——桌面端没有真实的播放状态上报，标成播放会和实际不符。

**两把锁为什么必须分开**：`screen.lock` / `screen.unlock` 管的是自绘的那层全屏遮盖（应用层），`system.lock` 走的是 `WindowsAPI.LockWorkStation()`（系统层）。系统锁一旦锁上，前面只剩 Windows 登录界面，任何命令都进不来，要解锁只能在机器前输凭据。它是单向动作，所以做成**按钮「锁定系统」**（`button.*_system_windows_lock`）而不是开关——开关点回去必然失败。想在锁屏后远程进去操作，用屏幕锁，或者在 `desktop-rtc-card` 的画面上直接输 Windows 密码。

来源实体按「设备 + 注册名」现查，找不到时退到 `unique_id` 尾部（`desktop_audio` / `desktop_session` / `desktop_display` / `desktop_active_window`），所以设备改名、实体 ID 重新 slug 化都不需要重配。来源实体还没上报过时，控制实体显示为不可用，不会给一个假状态。

两个必须知道的：

- **音量反馈有延迟**。桌面端是轮询上报（约 30–60 秒一轮），拖完滑条状态不会立刻跳，下一轮上报才对齐。
- **`screen.lock` 需要先在桌面端设过锁屏密码**，否则客户端会直接忽略这条命令，屏幕锁开关会自己弹回去。

静音暂时没做成开关：客户端上报的 `is_muted` 目前恒为 `false`（`DeviceStatusService.GatherDeviceStatus` 里写死），拿它当状态只会一直显示「未静音」。要的话得先在客户端把真实的静音状态读出来。

## 五张卡片

卡片源码在本仓库 `custom_components/ha_windows/frontend/`，说明见 `docs/cards/`。资源由集成自动注册，**不需要**手动拷文件或加资源条目。

| 卡片 | 用途 | 关键配置 |
| --- | --- | --- |
| `custom:desktop-rtc-card` | 远控主力：P2P 画面 + 全功能键鼠（手势、惯性、物理键盘映射、多屏） | `entity_id`、`prefer: auto\|relay`、`input_mode`、`sensitivity`、`ice_servers` |
| `custom:desktop-remote-card` | 无线键鼠（无画面），最省流量 | `entity_id`、`speed`、`start_enabled` |
| `custom:desktop-camera-card` | 摄像头画面 | `entity_id`、`auto_start`、`prefer` |
| `custom:desktop-stream-card` | 老的监控卡（能力已并入 rtc，保留给旧仪表盘） | `entity_id`、`prefer` |
| `custom:tv-remote-card` | Android TV 遥控：方向键长按连发、触控板轻点确定 / 双击返回 | `entity_id`、`repeat_ms` |

```yaml
type: custom:desktop-rtc-card
entity_id: notify.mobile_app_gong_si_dian_nao
prefer: auto
input_mode: auto
```

几个不能省的前提：

- `entity_id` 填那台设备的 notify 实体，卡片靠它反查 device 做多机串台过滤
- rtc / camera 卡依赖 `fire_event` 和「订阅非内置事件」，HA 用户和桌面端长期令牌都必须是**管理员**
- 建议把 `desktop_rtc_signal`、`desktop_stream_frame` 两个事件加进 `recorder.exclude.event_types`，否则数据库会被信令和推流帧灌满

如果之前手动把 `desktop-*.js` 拷进过 `config/www` 并在「资源」里加过，升级到本版本后**要把那些旧资源和旧文件删掉**：卡片已加 `customElements` 守卫不会报错，但同名的会以先加载的那份为准，容易出现「改了没生效」。

## 在线判定

HA 的 `notify` 对离线设备**照样返回成功**，消息会静默丢失。所以本集成自己判在线：

> 该设备下任意实体在最近 3 分钟内更新过 → 在线

离线时：按钮点了直接报错，不会假装发送成功。卡片里各有一份自己的判定（同 device 任一实体 **120 秒**内更新过即在线），并且按客户端的既定口径**只提示不禁用**——心跳停更不等于连不上，远控按钮永不置灰。

自动化里可以用「在线」传感器做前置条件：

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
| 屏幕 | `screen.off` `screen.on` | 无 |
| 屏幕（应用锁） | `screen.lock` `screen.unlock` | 无。`screen.lock` 是纯应用锁，没设密码时不执行，不会退回系统锁 |
| 屏幕（应用锁） | `screen.set_password` | 新密码 |
| 系统 | `system.lock` | 无。单向，只能锁，解不了 |
| 音量 | `audio.volume_set` | 0–100；另有 `audio.volume_up` `audio.volume_down` `audio.mute`（`true`/`false`） |
| 电源 | `system.sleep` `system.restart` `system.shutdown` | 无 |
| 应用 | `app.launch` / `app.open_url` / `app.window_focus` | 路径 / 网址 / 窗口标题 |
| 媒体 | `media.play_pause` `media.next` `media.prev` | 无 |
| 语音 | `tts.speak` / `tts.stop` | 要念的文本 / 无 |
| 剪贴板 | `clipboard.set` | 要写入的文本 |

卡片和按钮内部就是这么发的，等价于你在自动化里手写一条 `notify.send_message`。

## 尚未支持（需要客户端配合）

这些命令桌面端有，但结果**回不到 HA**，所以本版不暴露，避免"能调但没结果"：

- 截屏出图（客户端发的 `screenshot_result` 不是 mobile_app 合法类型，图会被 HA 丢弃）
- 屏幕分辨率、系统信息、鼠标坐标、窗口列表、剪贴板读取

等客户端把回传统一到 `fire_event` 后再补。

## 版本

当前 `2026.12.10.7`，对应桌面端 1.4.x 的命令集（`HomeAssistantDesktop/docs/commands.md`）。

## 如果这个项目对你有帮助，请我喝杯<del style="font-size: 14px;">咖啡</del>奶茶吧😘
|支付宝|微信|
|---|---|
<img src="https://github.com/shaonianzhentan/image/raw/main/ha_wechat/pay_alipay.png" align="left" height="160" alt="支付宝" title="支付宝">  |  <img src="https://github.com/shaonianzhentan/image/raw/main/ha_wechat/pay_wechat.png" align="left" height="160" alt="微信支付" title="微信">