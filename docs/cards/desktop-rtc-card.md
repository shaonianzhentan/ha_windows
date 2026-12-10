# 桌面远控卡片（desktop-rtc-card / P2P 优先 + HA 中转兜底）

**一张卡片，两种传输，自动选择。** 平时走 WebRTC 点对点（画面和输入都不过服务器），
P2P 打不通（对称 NAT / CGNAT / 没 IPv6）时自动降级到 HA 事件总线中转，功能不中断、只是变慢。

| | P2P 通道（默认） | 中转通道（兜底） |
|---|---|---|
| 画面 | WebRTC 数据通道，1600 宽 @约 10fps | `desktop_stream_frame` 事件，640 宽 @约 3fps |
| 输入 | 数据通道内 JSON，一帧到桌面 | `notify.send_message` 服务调用，一次往返 |
| 服务器负担 | 只转发十几条文本信令 | 每帧都过 HA |
| 拖拽 | 原生支持 | 支持（`mouse.down/up`，2026-11-21 补齐） |
| 锁屏画面 | 支持（SYSTEM 代理抓 Winlogon） | **不支持**，见第十二节 |
| 适用 | 日常远控 | NAT 打不通时的备用通道 |

旧的 `desktop-stream-card` 不再需要单独装来当备用——它的能力已经合并进来。
只有一处它还有用：`source: camera` 走摄像头看画面，这个能力已经拆成独立卡片（见下）。

## 三张卡片的分工（2026-11-21 拆分）

| 卡片 | 有没有画面 | 干什么 | 传输 |
|---|---|---|---|
| `desktop-rtc-card`（本卡） | 有（屏幕） | 看屏幕 + 完整远控 | P2P 优先，打不通降级 HA 中转 |
| `desktop-camera-card` | 有（摄像头） | 打开即开摄像头、关闭即停流 | P2P 优先，打不通降级 HA 中转 |
| `desktop-remote-card` | 没有 | 无线键鼠：触摸板 + 鼠标键 + 滚轮 + 方向键 + 键盘 | HA 命令通道 |

三者各自独立，配置都是同一个 `entity_id`（桌面端的 notify 实体）。

**两条 P2P 会话互不干扰**：桌面端按会话 id 分别持有会话，offer 里带 `source` 字段区分
（屏幕卡发 `"screen"`、摄像头卡发 `"camera"`），所以屏幕和摄像头可以同时开、同时看。
降级路径也拆干净了：HA 中转按 `(来源, 显示器)` 分通道（`screen:0` / `screen:1` / `camera:0`），
各通道独立抓图、独立自适应，两路都降级时同样互不抢源，只是 CPU 和带宽翻倍。

## 一、安装

1. 把 `desktop-rtc-card.js` 复制到 HA 的 `config/www/` 下，例如
   `config/www/desktop-rtc-card.js`
2. 设置 → 仪表盘 → 右上角「资源」→ 添加资源：
   - URL：`/local/desktop-rtc-card.js`
   - 类型：JavaScript 模块
3. 刷新页面（清缓存），添加卡片时选「桌面远控卡片（P2P）」。

或者用 YAML：

```yaml
type: custom:desktop-rtc-card
entity_id: notify.desktop_ohi7m83      # 桌面端的 notify 实体（必填）
monitor: 0                             # 可选：默认看第几块屏（0 = 主屏）
```

可选参数：

```yaml
prefer: auto                             # auto（默认）= 先试 P2P，失败自动降级；relay = 只用中转
local_cursor: true                       # 触屏时在指尖显示预测光标（P2P 低帧率下体感差别很大）
ice_servers:                            # 不填则用内置的两个 STUN
  - urls: stun:stun.chat.bilibili.com:3478
  - urls: stun:stun.l.google.com:19302
```

## 二、权限要求（重要）

HA 的 WebSocket 命令 `fire_event` 和「订阅非内置事件类型」都带 `require_admin`。
因此：

- **打开这个卡片的 HA 用户必须是管理员**；
- **桌面端登录 HA 用的长期令牌也必须是管理员账号的令牌**。

非管理员会表现为：卡片一直「等待桌面端应答…」，桌面端日志里出现
`订阅信令失败，稍后重试（需 HA 管理员账号）`。

## 三、它是怎么连的

```
浏览器（卡片）                          桌面端（RtcService/RtcSession）
    │  ① createDataChannel("ctl") + createOffer
    │────────── desktop_rtc_signal: kind=offer ──────────▶│
    │  ② 每条 ICE 候选一条事件                             │  rtcSetRemoteDescription("offer")
    │────────── kind=candidate ───────────────────────────▶│  库自动生成 answer
    │◀───────── kind=answer ───────────────────────────────│
    │◀───────── kind=candidate（STUN 得到的 srflx 等）──────│
    │◀───────── kind=state + monitors 清单 ────────────────│
    │  ③ ICE 打通 → DTLS → SCTP → ctl 通道 open           │
    │◀───────── 二进制 JPEG 帧（约 10fps）──────────────────│
    │────────── 文本 JSON 输入事件 ────────────────────────▶│  绝对坐标移动 / 点击 / 按键
```

**全程没有 TURN**：只配了 STUN，用来拿自己的公网映射做打洞。
打不通就降级到第十二节的中转通道（`prefer: auto` 默认行为），
顶部徽标会从绿色「P2P 直连」变成橙色「中转·低帧」。

## 四、多显示器（切换式）

通道打开后，桌面端会把显示器清单随 `state=connected` 一起下发：

```js
{ kind:"state", state:"connected",
  monitors:[
    { index:0, width:2880, height:1800, left:0,    primary:true  },
    { index:1, width:1920, height:1080, left:2880, primary:false }
  ] }
```

卡片按这份清单在画面下方渲染「屏1（主）2880×1800 / 屏2 1920×1080」按钮：

- 点按钮 → 通过数据通道发 `{"t":"mon","i":1}`
- 桌面端切换后，之后的帧都来自那块屏；鼠标坐标也按**所选屏的物理矩形**换算
- 帧头第 5 字节带屏号，卡片会丢弃切换瞬间还在路上的旧屏帧（不会闪一下别的屏）

主屏排在第 0 位，其余按左边界排序。左/上方的副屏可以带负坐标，抓图与坐标映射都支持。

**没做「两屏拼接」**：两屏同时看意味着 4800 宽被压到 1600，每屏只剩 1/3 分辨率，文字基本糊掉，
带宽还要翻倍。要看两屏就点两下按钮。

## 五、帧格式（ctl 通道，桌面端 → 浏览器）

```
[0x01][w: u16 LE][h: u16 LE][屏号: u8][来源: u8][安全桌面: u8][JPEG 数据...]
```

- 第 5 字节：屏号（摄像头会话恒为 0）
- 第 6 字节：来源，`0x00` = 屏幕、`0x01` = 摄像头（摄像头卡按它校验，串了就丢）
- 第 7 字节：`0x01` = 安全桌面帧（锁屏时由 SYSTEM 代理送上来）

浏览器侧用 `createImageBitmap` 解码后直接画到 canvas；解码跟不上就丢帧，
不会让延迟越滚越大。宽高直接以帧头为准，所以切屏后 canvas 比例自动跟着变。

## 六、输入事件（ctl 通道，浏览器 → 桌面端）

| t | 含义 | 字段 |
|---|---|---|
| `m` | 鼠标移动 | `x`、`y` 为 0~1 相对坐标（相对**当前所选屏**） |
| `d` | 按下 | `b`：0 左 / 1 右 / 2 中 |
| `u` | 抬起 | `b`：同上 |
| `c` | 点一下（按下+抬起） | `b`：同上 |
| `w` | 滚轮 | `d`：+1 上滚 / -1 下滚（每次 ±120） |
| `k` | 按键 | `v`：Windows 虚拟键码，`d`：1 按下 / 0 抬起 |
| `txt` | 文本输入（UTF-8） | `s`：整段字符串；走 `SendInput` 的 `KEYEVENTF_UNICODE`，中文/emoji 都能打（2026-11-21 新增） |
| `mon` | 切换显示器 | `i`：显示器索引（0 起） |
| `bye` | 结束会话 | — |

键盘用 `KeyboardEvent.code` 映射（`KeyA`→65、`Digit0`→48、`F1`→112…），
布局无关；老浏览器兜底用 `keyCode`。

## 七、踩过的坑（都已在代码里处理）

1. **libdatachannel 状态常量错位**：枚举从 `RTC_NEW=0` 起，`connected` 是 2 不是 1。
   按 1 判断会把「已连接」当成「已断开」。
2. **不能在库的回调线程里销毁 PeerConnection**：`rtcDeletePeerConnection` 会等回调返回，
   在回调内部调用就是自己等自己，直接死锁。销毁统一丢线程池。
3. **混合 DPI + 多线程**：主屏 2880×1800@192%、副屏 1920×1080@96% 时，
   `SetCursorPos` 会被调用线程的 DPI 上下文虚拟化（物理 2850 落成 1425）。
   现在改用 `mouse_event` 的 `ABSOLUTE|VIRTUALDESK` 归一化定位，分子分母同源，缩放因子抵消。
4. **不要用 `System.Windows.Forms.Screen.AllScreens`**：它是进程级缓存、且受线程 DPI 上下文影响。
   实测切副屏时它只报 1 块屏，`Screenshot(1)` 越界退回主屏，画面变成主屏比例。
   现在直接用 `EnumDisplayMonitors + GetMonitorInfo` 实时枚举。
5. **切屏竞态**：抓图用旧屏号、写帧头用新屏号，会发出一帧「内容旧屏、标记新屏」的帧。
   现在屏号在函数开头取一次，抓图和帧头共用同一个值。

## 八、常见问题

**一直停在「等待桌面端应答…」**
1. 桌面端在不在线；
2. HA 用户/令牌是不是管理员（见第二节）；
3. 桌面端日志里有没有 `已订阅信令事件 desktop_rtc_signal`。

**能连上但画面黑**
先确认那块屏本身有没有内容（多屏时副屏常常是关着的/没输出）。
另外帧是二进制消息，自建页面时记得 `dc.binaryType = "arraybuffer"`。

**连接失败 / 一直是 connecting**
纯 P2P 的固有风险：两端都在对称 NAT 或 CGNAT 后面就打不通。
现在会自动降级到中转（第十二节），所以表现为「能连上但画面慢、点击有延迟」，而不是彻底连不上。
想彻底解决就打洞成功——体积最大的一招是给家宽开 IPv6，本机目前没有全局 IPv6 地址，
开启后跨网成功率会从「七八成」抬到「基本都能连」。

**画面是绿色的「中转·低帧」**
说明 P2P 没打通，走的是 HA 中转。想排查：看桌面端日志里有没有 `P2P 降级：<原因>`；
`prefer: relay` 可以强制只用中转来对照。

**建议把信令事件排除出 recorder**

```yaml
recorder:
  exclude:
    event_types:
      - desktop_rtc_signal
```

## 九、实测记录（2026-11-20，双屏 2880×1800@192% + 1920×1080@96%）

| 项目 | 结果 |
|---|---|
| 通道 | `connected`，`ctl` open |
| 主屏画面 | 1600×1000、4~9fps、约 2.3Mbps |
| 副屏画面 | 1600×900、9fps、约 1.6Mbps（该屏本身无输出，画面为纯黑，独立截屏复核一致） |
| 切屏 | 双向切换正常，切回时日志出现「丢弃非当前屏的帧(屏2)」 |
| 主屏坐标 | 0.99, 0.5 → 物理 (2850, 900) ✔ |
| 副屏坐标 | 0.99, 0.5 → 物理 (4780, 540) ✔ |
| 输入注入 | 鼠标移动实测生效（1004,846 → 720,450） |

跨公网（手机蜂窝 → 家宽）尚未实测，取决于两端 NAT 类型。

## 十、锁屏（Windows 登录界面）远控

这一节是可选功能，**不装也不影响上面所有内容**。装了之后，机器锁屏了也能看到登录界面、能输密码。

### 为什么必须多一个服务

Windows 有"桌面"隔离：你平时用的那个叫 `Default`，锁屏和登录界面跑在另一个叫 `Winlogon` 的桌面上，UAC 那个变暗的框又是第三个（`Secure`）。

规则是硬的：**每个线程都在某一个桌面上，`SendInput` 和 `BitBlt` 只对自己所在的那个桌面生效。** 普通程序（哪怕以管理员身份运行）去打开 `Winlogon` 会直接拿到"拒绝访问"，因为那个桌面的 ACL 只放 SYSTEM 和 TrustedInstaller。

所以需要一个**在锁屏发生之前就已经是 SYSTEM 身份**的东西。这就是 `HASecureHelper.exe`。

### 安装 / 卸载

```cmd
:: 以管理员身份运行
HASecureHelper.exe --install
HASecureHelper.exe --uninstall      :: 卸载
```

安装后是自启动服务（`LocalSystem`），开机即运行。卸载后系统恢复原样，不留任何驱动或注册表改动。

### 组成

| 部件 | 身份 / 位置 | 职责 |
|---|---|---|
| `HASecureHelper.exe`（服务） | SYSTEM，Session 0 | 只做三件事：持有 SYSTEM 令牌、在活动会话里拉起代理、代理挂了重拉 |
| 代理进程（同一 exe，`--agent`） | SYSTEM，Session 1，`winsta0\Winlogon` | 抓登录界面 + 注入输入 + 走管道收发 |
| 主程序 | 你的用户会话 | 守着管道，把帧塞进 WebRTC，把输入命令转发回去 |

代理常驻，但**未锁屏时每秒只做一次 `OpenInputDesktop` 轮询**，不抓图、不解码、不占 CPU。

### 数据流

```
浏览器  ←WebRTC→  主程序  ←ha-secure-frame / ha-secure-input→  代理(SYSTEM)
```

帧头第 7 字节（原来是保留位）现在标记 `0x01 = 安全桌面`，卡片据此显示"锁屏中"提示条，并自动收起切屏按钮。

### 安全边界

两条管道的访问控制**由内核执行**，不是连上来再查令牌：

- `ha-secure-frame`（代理→主程序）：SYSTEM + 当前用户可连。读自己的屏幕本来就不越权。
- `ha-secure-input`（主程序→代理）：**只放 SYSTEM**。这条管道能让代理往登录界面打字，等于登录界面的键盘；如果同用户的普通进程也能连，它就是一个提权通道。

### 已知限制

1. **锁屏时只能看主屏**。Windows 的登录界面只在主屏渲染，多屏切换在这一状态下自动失效（解锁后恢复）。
2. **看不到密码明文**。只能看到圆点，也拿不到输入的字符——代理只是站在键盘的位置盲打，这是 LogonUI 的保护机制。
3. **UAC 的 `Secure` 桌面暂未支持**。它是第三个桌面、按需创建，出现的那几秒远控会卡住，手动点是即可。
4. 若系统策略要求按 Ctrl+Alt+Del 才能登录，还需要 `SendSAS`（同样只有 SYSTEM 可调），当前版本没做。

### 实测记录（2026-11-20 14:16，本机）

| 项目 | 结果 |
|---|---|
| 服务 → 代理跨会话拉起 | `已拉起代理 pid session=1 desktop=winsta0\Winlogon` |
| 管道握手 | 帧/输入两条均连通，连接后稳定不掉 |
| 锁屏帧 | `1600x1000`（源 2880×1800）、`secureFlag=1`、约 36–53KB/帧 |
| 键盘注入 | `K 49`（字符 `1`）送达，密码框出现一个圆点 + "显示密码"图标 |
| 解锁 | 帧自动停止，1.5 秒后回落到本地抓屏 |

## 十一、触屏手势与 PC 鼠标（2026-11-21 新增）

卡片只有一个画面，**触摸它就是控制那台电脑的鼠标指针**。触屏语义有两种，用 `input_mode` 切换（2026-11-22 新增）：

| `input_mode` | 语义 | 适合 |
|---|---|---|
| `trackpad`（默认，写 `auto` 等同） | 整块画面 = 触摸板：手指滑动让指针**相对位移**，指针本身留在原地 | 手大、怕手指和手掌挡住箭头；滑一下动一点，像笔记本触摸板 |
| `direct` | 点哪指针就跳哪（绝对定位），旧版语义 | 习惯「点哪去哪」、要一把定位到屏幕角落 |

```yaml
type: custom:desktop-rtc-card
entity_id: notify.gong_si_dian_nao
input_mode: trackpad   # trackpad | direct | auto（auto 等同 trackpad）
sensitivity: 0.8       # 0.3~4，触摸板模式的移动倍率（越大滑一点动得越多）
```

判定依据是 Pointer Events 的 `pointerType`：`touch` / `pen` 走触屏语义，`mouse` 永远是真鼠标语义（绝对移动 + 直通按键，不猜手势）。
手机浏览器、平板、鸿蒙/安卓的 Chromium WebView、桌面浏览器都是同一套代码，不依赖平台私有 API。

### 触屏手势（`input_mode: trackpad`，默认）

| 操作 | 效果 |
|---|---|
| 单指滑动 | **指针相对移动**：位移 × `sensitivity` × (远端宽度 ÷ 画面宽度)，亚像素攒够 1px 才发，30Hz 节流；发的是 `{a:"rel",dx,dy}`，从不让指针瞬移到触点 |
| 抬指惯性 | 60ms 内的滑动尾部继续走一点（±90px 封顶） |
| 单指轻点（<260ms，位移<12px） | 左键单击，**原地点击**（`at:false`，指针不动） |
| 双击（320ms 内再落下） | 按住左键拖拽：落下即 `down`，抬指 `up`（选文字、拖窗口） |
| 长按 480ms 不动 | 右键单击（原地），附一次振动反馈 |
| 双指轻点 | 右键单击（原地） |
| 双指同向上下滑 | 滚轮，34px 一格；判定用「累计间距变化 vs 累计中点位移」，两指不完全平行也走滚轮，不会误判成缩放 |
| 双指张开 / 捏合 | 本地缩放 0.6~3.0，只缩放画面、不发任何指令 |
| 键盘面板 | Esc / Enter / 复制(ctrl,c) / 粘贴(ctrl,v) / Tab / 退格 / Del / 四方向键 |
| 文本输入框 | 手机软键盘打的整段文字 → `t:"txt"`，中文直接进桌面（不再只能打 ASCII） |

### 触屏手势（`input_mode: direct`，旧版语义）

| 操作 | 效果 |
|---|---|
| 单指按下 | 指针瞬移到触点并发 `down` |
| 单指移动 | 指针绝对跟随触点（30Hz 节流） |
| 抬指 | `up`；没移动且 <260ms 当单击 |
| 长按 / 双指轻点 / 双指滑 / 捏合 | 与 trackpad 模式相同 |

### PC 鼠标

| 操作 | 效果 |
|---|---|
| 移动 | 指针移动（30Hz 节流，P2P 下基本跟手） |
| 左/右/中键按下抬起 | 直通 `d` / `u` |
| 滚轮 | 直通 `w` |
| 双击 | 由 Windows 自己识别（两次自然的 down/up，卡片不猜） |
| 右键菜单 | 卡片一律 `preventDefault`，避免 HA 自己弹菜单抢事件 |
| 物理键盘 | `keydown`/`keyup` → 虚拟键码；输入法组合期间（`isComposing`）不拦截，`compositionend` 把整段发 `txt` |

### 本地预测光标

触屏按下时在指尖画一个圆环，**零延迟跟随手指**，900ms 无操作自动淡出（`local_cursor: false` 可关）。
作用很实际：P2P 打到 10fps 时，远端光标回帧要 100ms 以上，没有这个环手指会觉得"点在空气上"。
AnyDesk 的 touchpad 模式、RustDesk 的触摸板模式都有这层；鼠标 `pointerType` 时不显示。

## 十二、P2P 打不通时：自动降级到 HA 中转（2026-11-21 新增）

### 什么时候降级

任一条件成立即降级，且**只降一次**（不会来回抖）：

1. 发出 offer 后 `10s` 内没等到 answer；
2. answer 到了但 `15s` 内数据通道没 open；
3. `pc.connectionState === "failed"`；
4. 已连上但数据通道被关闭（`dc.onclose`）。

降级动作：先补一条 `bye` 信令让桌面端回收 P2P 会话 → 拆 PeerConnection → 起中转流。
界面上通道徽标由绿色「P2P 直连」切成橙色「中转·低帧」，其余交互完全不变。

### 中转运什么

```
画面：桌面端 fire_event  desktop_stream_frame（base64 WebP，每帧都过 HA）
输入：浏览器 notify.send_message  message=<命令名>  title=<参数>
```

注意命令与参数是**分开**的：`message` 里只能有命令名（桌面端拿它做 switch），
参数一律放 `title`（逗号分隔）；`screen.*` 命令的参数则是推流描述符 `screen,<viewerId>,<monitor>`
（`stream_stop` 只认 viewerId 一个参数）。这是老 notify 通道的既有约定。

| 命令 | 参数 | 说明 |
|---|---|---|
| `screen.stream_start` | monitor 索引 | 开始推流，同时回一份显示器清单 |
| `screen.stream_keepalive` | — | 卡片每 3s 发一次，桌面端超时就停流（防卡死） |
| `screen.stream_stop` | — | 停止推流（断开时必发） |
| `mouse.move` | x,y 绝对像素 | 卡片 90ms 合并一次，避免刷爆服务调用 |
| `mouse.down` / `mouse.up` | left/right/middle | **本次新增**，拖拽必需（`click_left` 是原子 down+up，中间插不进移动） |
| `mouse.click_left` / `_right` / `_middle` | x,y 绝对像素 | 点一下 |
| `mouse.scroll` | ±1 | 滚轮 |
| `keyboard.type` | 文本 | 中文可打 |
| `keyboard.key` | Enter/Esc/Tab/F5… | 单键 |
| `keyboard.hotkey` | ctrl,c 之类 | 组合键 |

**坐标换算必须用帧事件里的 `desktop_width` / `desktop_height`**（这是本次新加的字段，值是所选屏的物理分辨率）。
中转帧是 640 宽的缩略图，拿帧尺寸当屏幕尺寸去乘，指针会偏到 3 倍开外。

### 为什么它只能当兜底

1. **输入是一次服务调用往返**：连续 `mousemove` 跑不动，只能收敛成"跳点 + 点击"，拖拽靠 `down`/`up` 两次调用拼；
2. **画面 640 宽、约 3fps**，P2P 是 1600 宽、约 10fps；
3. **多一跳延迟**：浏览器到 HA 的 RTT + HA 到桌面的 RTT。

### 已知限制

- **锁屏（Winlogon / 登录界面）画面在中转模式下看不到**：安全桌面帧只能由 SYSTEM 代理走 P2P 通道送出，
  中转链路的 `StreamService` 跑在你的用户会话里，拿不到那个桌面。要用锁屏远控必须 P2P 通。
- `keyboard.type` 不分片，一次发完；超长文本受 HA 服务调用的消息大小限制。
- 中转需要 HA 能收到 `notify` 服务（普通用户权限即可，不要求管理员）。


