# 电视遥控卡片（tv-remote-card）

在 HomeAssistant 面板里控制电视上的「家庭助理 TV」。按钮、触控板、文本粘贴都是通过
**HA 的 notify 服务下发**，电视端订阅 mobile_app 的推送通道接收命令后执行。

## 两条控制通道的分工

| 场景 | 通道 | 说明 |
| --- | --- | --- |
| 还没登录 / 配网阶段 | 扫码直连 `http://<电视IP>:8124/?token=...` | App 设置页有二维码，内置手机遥控页，走局域网 HTTP + WebSocket，不需要 HA 账号 |
| 登录成功之后 | notify 服务 + 本机推送通道 | 本卡片用的就是这条：不需要知道电视 IP，HA 用 https 访问也不会被浏览器按混合内容拦掉 |

卡片不直连 8124，也不需要在卡片里填 IP / token。

## 安装

1. 把 `tv-remote-card.js` 放到 HA 的 `config/www/` 下（例如 `config/www/tv-remote-card.js`）。
2. 在「设置 → 仪表盘 → 资源」里新增资源：
   - URL：`/local/tv-remote-card.js`
   - 类型：JavaScript 模块
3. 添加卡片（YAML 模式）：

```yaml
type: custom:tv-remote-card
entity_id: notify.mobile_app_xxx    # 电视这台设备的 notify 实体
title: 客厅电视
trackpad: true                      # 是否显示触控板，默认 true
repeat_ms: 250                      # 方向键长按连发间隔，默认 250ms
```

`entity_id` 填电视注册进 HA 后生成的那个 `notify.` 实体。在「开发者工具 → 状态」里
搜 `notify.` 即可找到，实体所属设备就是电视。

## 卡片上的操作

- 方向键：按下即发一次；按住 600ms 后按 `repeat_ms` 间隔连发（电视上长按走列表用）。
- 确定 / 返回 / 主页 / 菜单：单击发一次。
- 触控板：滑动 = 移动光标（`remote.scroll`），轻点 = 确定，320ms 内双击 = 返回。
- 输入：整段文本粘贴到电视网页当前输入框（`remote.paste`），支持中文。

## 电视端命令协议

与 `HomeAssistantDesktop` 的约定一致：**message = 命令名，title = 参数**。

| message | title | 行为 |
| --- | --- | --- |
| `remote.key` | `19` / `20` / `21` / `22` / `23` / `4` / `82` / `3`，或 `up` / `down` / `left` / `right` / `enter` / `back` / `menu` / `home` | 注入一次遥控按键 |
| `remote.paste` | 文本内容 | 粘贴到当前网页输入框 |
| `remote.scroll` | `dx,dy` | 光标模式下按位移移动光标 |

键码与内置手机遥控页一致：上 19、下 20、左 21、右 22、确定 23、返回 4、菜单 82、主页 3。

电视端解析在 `Services/TvPushCommandBus.cs`，收到后交给 `MainPage` 的同一个处理函数，
和局域网遥控（`RemoteControlServer`）走完全一样的执行路径。不是 `remote.` 开头的推送仍然当普通通知弹悬浮窗。

## 限制

- 命令要靠电视端进程收到并执行：电视 App 被系统彻底杀掉、或界面还没起来时，命令会丢弃
  （常驻前台服务只保证推送通道活着）。卡片底部会根据设备实体最近两分钟有没有上报状态提示在线情况。
- 推送通道依赖设备注册时声明了 `push_websocket_channel`，电视端 `TVMobileAppService.GetPushConfigAsync()`
  已经声明；如果换过 HA 实例或重装过 App，重新登录一次让设备重新注册即可。
- 一次按键 = 一次 HA 服务调用，连发时请勿把 `repeat_ms` 设得过小（低于 120ms 会被配置表单的下限挡住）。
