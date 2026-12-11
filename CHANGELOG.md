# 改动记录

按时间倒序，最新在最上面。时间为提交时间。

## 2026-12-11 19:30 修复：HA 删掉 `MEDIA_PLAY_PAUSE` 特性位，添加设备后条目直接 setup 失败（2026.12.11.1）

**原因（用户）**：「关联了那个设备之后出现的问题」——添加集成、选中桌面端设备提交后，条目立刻变成 `setup_error`，实体一个都出不来。

**根因（实测得出，非推测）**：`media_player.py` 第 65 行用了 `MediaPlayerEntityFeature.MEDIA_PLAY_PAUSE`，而 HA 现版本的枚举里**已经没有这个成员**（HA 2026.11.3 实测成员只有 `PLAY`、`PAUSE`，没有 `PLAY_PAUSE`）。特征位在**模块导入阶段**求值，所以 `media_player` 平台 import 就抛 `AttributeError` → `async_forward_entry_setups` 抛 `ImportError: Exception importing custom_components.ha_windows.media_player` → `__init__.py` 的 `async_setup_entry` 整体失败 → 条目 `state: setup_error`。

复现与取证（测试环境，HA 2026.11.3，`/home/pi/.homeassistant`）：
- 未修前通过 REST `POST /api/config/config_entries/flow` 走真实流程，提交后返回 `"state": "setup_error"`；
- 日志逐字：`AttributeError: type object 'MediaPlayerEntityFeature' has no attribute 'MEDIA_PLAY_PAUSE'`，随后 `Error setting up entry DESKTOP-OHI7M83 for ha_windows`。

**改动**：
- `media_player.py`：`_attr_supported_features` 里 `MEDIA_PLAY_PAUSE` 拆成 `PLAY | PAUSE`。
- `media_player.py`：补 `async_media_play()` / `async_media_pause()`，与既有的 `async_media_play_pause()` 一样都发 `media.play_pause`——客户端只有一个切换命令，没有独立 play / pause，HA 这三个服务落到设备上是同一个动作（注释已写在代码里）。
- `manifest.json`：版本 `2026.12.10.17` → `2026.12.11.1`。

**验证（全在测试环境跑通）**：
- `py_compile` 过。
- 重新走添加集成流程：返回 `"state": "loaded"`，不再是 `setup_error`。
- 实体注册表出现两个实体：`binary_sensor.desktop_ohi7m83_zai_xian`（state `on`）、`media_player.desktop_ohi7m83_mei_ti`。
- 媒体播放器的 `supported_features = 17845`，对应 TURN_ON+TURN_OFF+VOLUME_SET+VOLUME_STEP+PREVIOUS_TRACK+NEXT_TRACK+PLAY+PAUSE，逐位核对无误。
- 五张卡片资源全部 200：`/ha_windows/desktop-rtc-card.js`、`desktop-camera-card.js`、`desktop-remote-card.js`、`desktop-stream-card.js`、`tv-remote-card.js`（`Content-Type: text/javascript`），说明 `StaticPathConfig` + `add_extra_js_url` 这条路也通了。
- 日志除「自定义集成未经测试」这条通用提示外，`ha_windows` 无任何 ERROR/Traceback；先前那条 `Detected blocking call to import_module` 属于导入失败的副产物，已随之消失。

**没验到的**：媒体播放器的实际控制（音量/媒体键/屏幕锁）没测——测试环境里 `DESKTOP-OHI7M83` 只注册了 `device_tracker` / `notify` / `battery_level`，没有 `desktop_audio`、`desktop_session`、`desktop_display`、`desktop_active_window` 四个来源传感器，所以实体按设计显示 `unavailable`（`BoundEntity.available` 要求四个来源都在）。要验控制得让桌面端客户端连上并上报。

**备份**：`_backup/2026-12-11-media-feature/media_player.py.bak`、`manifest.json.bak`；上一个提交 `5e962eb` 可回滚。

## 2026-12-10 20:2x 实体收敛到 2 个：只留媒体播放器 + 在线传感器（2026.12.10.17）

**原因（用户）**：「我要那么多实体干啥，不要的都删除掉。」此前 17 个实体（12 个按钮 + 音量数字 + 屏幕锁开关 + 显示器开关 + 在线 + 媒体播放器）里，只有媒体播放器是用户真正要的。

**改动**：
- 删除 `button.py`、`number.py`、`switch.py` 三个平台文件（连同「锁定系统」「熄屏/亮屏」「静音」「休眠/重启/关机」「音量数字实体」「屏幕锁开关」「显示器开关」全部实体）。
- `const.py`：`PLATFORMS` 收为 `["binary_sensor", "media_player"]`。
- `media_player.py`：补 `MEDIA_PLAY_PAUSE | PREVIOUS_TRACK | NEXT_TRACK` 三个 feature，对应 `media.play_pause` / `media.next` / `media.prev`（原来这三个能力在按钮上，删按钮不能把能力丢掉）；音量 `VOLUME_SET` / `VOLUME_STEP` 与开关（屏幕锁）保持不变。
- `README.md`：实体表改成两行；「做/不做」、自动出现清单、离线说明、两把锁说明同步改写（不再提按钮与锁定系统实体）。
- `__init__.py` / `media_player.py` 顶部文档同步。
- 版本 `2026.12.10.16` → `2026.12.10.17`。

**留给用户的取舍**：锁定系统（`system.lock`）、熄屏/亮屏（`screen.off` / `screen.on`）、休眠/重启/关机这些**没有**对应的 HA 实体了，需要时请走卡片或自动化直接 `notify.send_message`。系统锁是单向动作，本来也不适合做成开关。

**验证**：`py_compile` 过 const / media_player / __init__ / binding / binary_sensor / entity / device；组件内 grep `button.py|number.py|switch.py` 引用只剩 PLATFORMS（已改）；frontend 卡片不引用任何 button/number/switch 实体，无残留。

**备份**：上一个提交 `f5bfd3a` 可回滚。

## 2026-12-10 19:40 只留最新 HA 的 brand 路径，删掉旧版兼容图标（2026.12.10.16）

**原因（用户）**：不用兼容旧版，直接适配最新 HA。

**改动**：
- 删除仓库根的 `brand/icon.png`、`brand/logo.png`、`icon.png`、`logo.png`（这四份是为旧 HACS / 旧 HA 兼容留的）。
- 品牌图只保留 `custom_components/ha_windows/brand/`：`icon.png` 256、`icon@2x.png` 512、`logo.png` 1024×256、`logo@2x.png` 2048×512，尺寸符合官方要求（icon 256/512，logo 短边 128–256、@2x 256–512）。
- `hacs.json`：`homeassistant` 最低版本 `2024.7.0` → `2026.3.0`（本地 `brand/` 目录从 2026.3 起才被 HA 识别）。
- README 安装章节补一段 brand 路径与「换图必须重启 HA」的说明。
- 版本 `2026.12.10.15` → `2026.12.10.16`。

**验证**：`git ls-files` 中图标只剩 `custom_components/ha_windows/brand/` 四个文件。

**备份**：上一个提交 `c519e83` 可回滚。

## 2026-12-10 19:28 锁命令归位 screen.* / system.lock，状态改由实体属性透传（2026.12.10.15）

**原因（用户）**：锁屏命令统一成 `screen.lock` / `screen.unlock` / `screen.set_password`；`lock.status` 不要了，锁状态放进实体属性；插件只管控制，数据一律来自设备。

**改动**：
- `button.py`：锁屏 → `screen.lock`、解锁 → `screen.unlock`；「上报锁屏状态」按钮删除（12 个按钮）；「锁定系统」命令 `system.lock`、key 改 `system_lock`。
- `switch.py`：屏幕锁写 `screen.lock` / `screen.unlock`；新增属性 `locked` / `system_locked` / `lock_reason`，全部直读 `desktop_session` 的 `is_custom_locked` / `is_locked` / `custom_lock_reason`，插件不缓存。
- `media_player.py`：开关改 `screen.lock` / `screen.unlock`，属性补 `lock_reason`。
- `frontend/desktop-stream-card.js`：不动，它的「锁屏」按钮发的正是 `screen.lock`，现在语义确定（纯应用锁）。
- `README.md`：命令表 `lock.*` 整族移除，`屏幕（应用锁）` 与 `系统` 分行；补屏幕锁属性说明。
- 版本 `2026.12.10.14` → `2026.12.10.15`。

**必须同时做**：客户端 `HomeAssistantDesktop/Services/CommandService.cs` 同版本更新，旧客户端不认 `screen.lock` / `system.lock`。

**已知行为**：`screen.lock` 在没设锁屏密码的机器上是静默无效（客户端忽略），开关会弹回；实体属性跟着设备轮询，锁屏后最长滞后约一分钟。

**验证**：`py_compile` 过 button/switch/media_player；`node --check` 过 stream 卡；组件内 grep `lock.lock|lock.unlock|lock.status|lock.set_password|screen.windows_lock` 零残留。

**备份**：上一个提交 `deed9b4` 可回滚。

## 2026-12-10 19:13 系统锁从 switch 改成 button（2026.12.10.14）

**原因（用户）**：单向的动作不该做成 switch 实体，点回去必然失败。

**改动**：
- `switch.py`：删掉 `WindowsSystemLockSwitch`（key `system_lock`）及其注册，去掉不再需要的 `HomeAssistantError` 导入；模块注释改成「只放双向的东西」。
- `button.py`：新增按钮 `system_windows_lock`「锁定系统」，命令 `screen.windows_lock`。
- 按钮总数 12 → 13；switch 实体 3 → 2。
- README 控制实体表删掉系统锁那行，「两把锁为什么必须分开」改写为「系统锁是单向动作，做成按钮」。
- 媒体播放器的 `system_locked` 属性保留，它只读展示，不需要可写。

**注意（已装过的环境）**：旧的 `switch.*_xi_tong_suo` 会变成无主实体，删掉；新按钮会在重载后出现。

**验证**：`py_compile` 通过（switch.py、button.py）。系统锁按钮只能在真机上点一次看效果——点了会锁屏并断开命令通道，属预期。

**备份**：上一个提交 `357f662` 可回滚。

## 2026-12-10 18:42 锁的两个实体改叫「屏幕锁 / 系统锁」（2026.12.10.13）

**原因（用户）**：应该按 screen / system 来分——system 是系统，screen 是应用。

**改动**：
- `switch.py`：`WindowsLockSwitch`（key `lock`，名「应用锁屏」）→ `WindowsScreenLockSwitch`（key `screen_lock`，名「屏幕锁」，`mdi:lock-outline`），实际语义不变：`is_custom_locked` + `lock.lock` / `lock.unlock`，即客户端 `screen.lock` 那一族的应用层全屏遮盖。
- `WindowsSystemLockSwitch` 名字由「系统锁屏」改为「系统锁」（key 仍是 `system_lock`），命令仍是只能 `screen.windows_lock`。
- 显示器开关名由「屏幕」改为「显示器」（key `display` 不变），避免和「屏幕锁」混在一起。
- `media_player.py`：`app_locked` 属性改名 `screen_locked`，文案统一为「屏幕锁」。
- README 表格与说明同步。

**注意（已装过的环境）**：`屏幕锁` 的 unique_id 由 `{device_id}_lock` 变成 `{device_id}_screen_lock`，旧的 `switch.*_suo_ping` 会变成无主实体，删掉即可。

**验证**：`py_compile` 通过；README 里已无「应用锁屏」旧称。

**备份**：上一个提交 `7945b9f` 可回滚。

## 2026-12-10 18:40 媒体播放器的开关改挂应用锁屏（2026.12.10.12）

**原因（用户）**：开关别用屏幕，也别碰系统锁——容易把系统锁住、把连接断掉。改用应用锁的开关。

**改动（`media_player.py`）**：
- `turn_on` → `lock.unlock`、`turn_off` → `lock.lock`（原来是 `screen.on` / `screen.off`）。
- `state` 简化为 `off`（应用锁屏生效）/ `on`（其余），不再有 `idle`。
- 应用锁屏生效时 `media_title` 返回 `None`（锁着时屏幕内容对远程没意义），`display_on` / `system_locked` 仍在属性里可查。
- 读的是 `is_custom_locked`，系统锁屏仍然只体现在属性 `system_locked`，不会再驱动开关。

**理由（依据客户端代码）**：`screen.windows_lock` 走 `WindowsAPI.LockWorkStation()`，一旦锁上前面只剩 Windows 登录界面，notify 通道虽然还在，但界面不可操作、体验等同断联；自绘锁屏（`lock.*`）是可远程解的，适合当开关。

**验证**：`py_compile` 通过；文件内已无 `screen.` 命令调用，只剩 `lock.lock` / `lock.unlock`。

**备份**：上一个提交 `e6148b5` 可回滚。

## 2026-12-10 17:21 新增媒体播放器实体，锁屏拆成系统锁屏 / 应用锁屏（2026.12.10.11）

**原因（用户）**：生成一个媒体播放器实体方便映射——音量=系统音量、标题=当前活动窗口；并把系统锁屏和应用锁屏分开。

**依据（客户端 `CommandService.cs`）**：`lock.lock` / `lock.unlock` 走 `LockScreenService.RequestLock/RequestUnlock`（自绘全屏锁）；`screen.windows_lock` 走 `WindowsAPI.LockWorkStation()`（系统锁）；`screen.lock` 是「有密码走自绘、没密码退回系统锁」。`DeviceStatusService` 的会话传感器分别上报 `is_locked` 和 `is_custom_locked`，正好能分开判。

**改动**：
- `binding.py`：`SOURCE` 单源改为 `SOURCES` 多源字典，新增 `source_value()` / `source_attr()`；监听改为跟踪一组实体，`available` 要求所有来源都已上报。新增 `SOURCE_ACTIVE_WINDOW`（`desktop_active_window`）。
- 新增 `media_player.py`：`WindowsMediaPlayer`，`volume_level` 读 `desktop_audio`（÷100），`media_title` 读 `desktop_active_window`，开关即屏幕亮灭；状态 `off`（屏幕灭）/ `idle`（任一锁屏生效）/ `on`。支持 `TURN_ON`/`TURN_OFF`/`VOLUME_SET`/`VOLUME_STEP`。**没有**声明 `VOLUME_MUTE`——客户端 `is_muted` 恒 false，声明了就是个假按钮。
- `switch.py`：原来的单一「锁屏」拆成 `WindowsLockSwitch`（`is_custom_locked`，`lock.lock` / `lock.unlock`）与 `WindowsSystemLockSwitch`（`is_locked`，只能 `screen.windows_lock`）；系统锁的 `turn_off` 直接抛 `HomeAssistantError` 说明为什么解不了。
- `number.py`、`switch.py` 适配新的多源接口。
- `const.py`：`PLATFORMS` 增加 `media_player`。

**已知限制**：媒体状态用 `on` 不用 `playing`（客户端无播放状态上报）；音量回读仍受客户端轮询周期影响（30–60s）。

**验证**：5 个 py 文件 `py_compile` 通过；`source_value/source_attr` 调用点已逐一核对 key 与来源一致。

**备份**：上一个提交 `8f8f1d2` 可回滚。

## 2026-12-10 17:14 补控制实体：音量数字实体 + 锁屏/屏幕开关（2026.12.10.10）

**原因（用户）**：要的是「控制」这一块——音量应该是个数字实体、实际值关联系统音量；锁屏应该是个开关、状态读设备里的实体。此前只做了命令按钮，属于「一下子」而不是「可调」。

**依据（读客户端源码确认）**：桌面端 `DeviceStatusService.BuildCategorySensors` 注册的传感器及其取值——
`desktop_audio` 系统音量：state 为整数字符串、单位 %，属性 `volume`/`is_muted`；
`desktop_session` 会话状态：state ∈ `active/idle/locked/shutting_down`，属性 `is_locked`/`is_custom_locked`；
`desktop_display` 显示器：state ∈ `on/off`。

**改动**：
- 新增 `binding.py`：`SourceSpec` + `find_source()`（先按注册名匹配，再退到 `unique_id` 尾部）+ `BoundEntity` 基类——解析来源实体、`async_track_state_change_event` 跟随来源状态、监听实体注册表变化在设备改名后重新绑定、来源缺失时 `available=False`。
- 新增 `number.py`：`WindowsVolumeNumber`，0–100 步长 1、滑块模式，`native_value` 读 `desktop_audio` 的 state，写入发 `audio.volume_set`。
- 新增 `switch.py`：`WindowsLockSwitch`（`会话状态 == locked`，写 `lock.lock` / `lock.unlock`）、`WindowsDisplaySwitch`（`显示器 == on`，写 `screen.on` / `screen.off`）。
- `const.py`：`PLATFORMS` 增加 `number`、`switch`。

**没做的**：静音开关。客户端 `GatherDeviceStatus` 里 `data.IsVolumeMuted = false` 是写死的，属性恒为 false，做成开关只会一直显示未静音；要做需先在客户端读真实静音状态。

**验证**：6 个 py 文件 `py_compile` 通过；客户端常量 `desktop_audio` / `desktop_session` / `desktop_display` 已逐一比对。

**备份**：上一个提交 `24bfa6c` 可回滚。

## 2026-12-10 17:06 配置条目只存 device_id，notify 实体改为运行时解析（2026.12.10.9）

**原因（用户）**：安装条目时为什么不只选设备、让插件自己读通知实体？设备名称一改，实体 ID 跟着变，写死的实体 ID 就废了。

**改动**：
- `device.py`：`WindowsDevice.__init__` 去掉 `notify_entity` 参数；新增 `notify_entity` 属性，每次访问时按 `device_id` 从实体注册表现查该设备下 `domain="notify"` 的实体，多个时优先 `platform="mobile_app"`，仍多个则取实体 ID 最小者并打 debug。`async_send` 改为先解析再校验实体是否存在，两条报错分开（无实体 / 实体不可用）。
- `config_flow.py`：schema 只剩设备选择，`VERSION = 2`；设备下暂时没有 notify 实体只记 info 不阻断（桌面端可能后连）；删除 `HaWindowsOptionsFlow`（再没有需要手动维护的字段）。
- `__init__.py`：新增 `async_migrate_entry`，把 v1 条目 data 里的 `notify_entity` 丢掉并升级到 v2；创建 `WindowsDevice` 改为三参。
- `const.py`：新增 `CONFIG_ENTRY_VERSION = 2`，`CONF_NOTIFY_ENTITY` 降级为「仅迁移用」。
- `binary_sensor.py`：`notify_entity` 属性无实体时返回空串。
- `strings.json`、`translations/en.json`、`translations/zh-Hans.json`：删掉 notify 相关的 3 个错误 key 和整个 options 段，文案改为「只选设备」。

**边界**：设备本身被删除后重建会产生新的 `device_id`，条目仍会失效——这种情况需要删掉条目重加，属于 HA 设备注册表的固有语义，不是本条改动引入的。

**验证**：7 个 py 文件 `py_compile` 通过，3 个 json 解析通过；全仓库已无 `data[CONF_NOTIFY_ENTITY]` 读取点，`CONF_NOTIFY_ENTITY` 只剩迁移分支引用。

**备份**：上一个提交 `92e95e0` 可回滚。

## 2026-12-10 16:40 补 brand 图标与 logo（2026.12.10.8）

**原因（用户）**：组件需要生成 brand 图标和 logo。

**依据**：HA 2026.3 起自定义集成可以自带品牌图，放 `custom_components/<domain>/brand/`，本地图优先于 brands 仓库；`icon` 必须 256/512 正方形，`logo` 短边 128–256（@2x 为 256–512）。HACS 侧要求仓库根有 `brand/icon.png`。

**改动**：
- 新增 `custom_components/ha_windows/brand/`：`icon.png` 256×256、`icon@2x.png` 512×512、`logo.png` 1024×256、`logo@2x.png` 2048×512，全部透明底、四角去白边。
- 图标：深海军蓝→HA 蓝对角渐变的圆角方块，白色显示器轮廓，屏幕内是房屋轮廓 + 一颗暖色光点（桌面端 + HomeAssistant 的双重含义）。logo：图标 + 「HomeAssistant 桌面助手」字标，字色 `#3F8FD6`，深浅主题下都可读。
- 仓库根另放 `brand/icon.png`、`brand/logo.png` 供 HACS 商店展示，同时保留根目录 `icon.png`、`logo.png` 兼容旧版 HACS。

**验证**：四张图均 PNG 无损、尺寸与官方要求一致；`icon.png` 四角 alpha=0（已去白底），`logo.png` 内容边界 (24,40)-(977,216) 无溢出。

**备份**：纯新增文件，回滚只需删除 `brand/` 两处目录。

## 2026-12-10 15:48 TV 遥控卡也并入托管，客户端与 TV 仓库的卡片目录全空（2026.12.10.7）

**原因（用户）**：TV 端的也搞过来。

**改动（本仓库）**：
- 从 `HomeAssistantTV/docs/tv-remote-card/` 拷入 `tv-remote-card.js` → `frontend/`，README → `docs/cards/tv-remote-card.md`；`customElements.define` 同样加 `customElements.get()` 守卫。
- `const.py` 的 `CARD_FILES` 增加 `tv-remote-card.js`（五张卡统一注册，URL `/ha_windows/tv-remote-card.js`）。
- README 卡片表增加 TV 行（`entity_id`、`repeat_ms`），版本行升到 `2026.12.10.7`。

**改动（客户端仓库 `D:\code\aliyun\HomeAssistant`）**：删除 `HomeAssistantTV/docs/tv-remote-card/`（js + README）；TV 的 csproj/README 里此前没有引用这两份文件，无需改引用。

**验证**：`node --check tv-remote-card.js` 通过；五个卡片文件的静态路径与大小核对通过。

**备份**：文件在客户端仓库 `7c22655` 之前的提交里；本仓库上一提交 `e69003d` 可回滚。

## 2026-12-10 15:44 四张卡片迁入本仓库托管，客户端仓库移除；删掉自造面板（2026.12.10.6）

**原因（用户）**：客户端仓库的卡片都由这个插件管理，那边移除掉。此前助手另写了一套侧栏面板，实际是 `desktop-rtc-card` / `desktop-remote-card` 的阉割重造，还违背了卡片「离线只提示不禁用」的既定口径。

**改动（本仓库）**：
- 从 `HomeAssistantDesktop/docs/` 拷入四张卡：`desktop-rtc-card.js`、`desktop-camera-card.js`、`desktop-remote-card.js`、`desktop-stream-card.js` → `custom_components/ha_windows/frontend/`，行为一字未改；对应 README 放到 `docs/cards/`。
- 四张卡的 `customElements.define` 加 `customElements.get()` 守卫，避免与 `config/www` 里残留的旧资源同时加载时抛「已定义」。
- `const.py`：删 `PANEL_*` 常量，新增 `CARD_FILES` 与 `CARD_URL`（`/ha_windows/{filename}`）。
- `__init__.py`：`_async_register_frontend` 改为循环注册四条静态路径 + 四条 `add_extra_js_url`，`STATIC_FLAG` / `JS_FLAG` 保证只执行一次；删除侧栏面板注册与 `async_remove_entry`。
- 删除 `frontend/ha-windows-panel.js`（自造面板，能力已被 rtc/remote 卡覆盖）。
- README：新增「四张卡片」章节（含卡片配置项、管理员权限、recorder 排除建议、旧资源清理提示），版本行升到 `2026.12.10.6`。

**改动（客户端仓库 `D:\code\aliyun\HomeAssistant`）**：删除 `HomeAssistantDesktop/docs/desktop-{rtc,camera,remote,stream}-card/` 四个目录（js + README 已迁出），根 CHANGELOG 追加记录。TV 的 `tv-remote-card` 属 TV 仓库、本次未动。

**验证**：`node --check` 四张卡通过、`python -m py_compile` 七个 py 通过、manifest 版本读出 `2026.12.10.6`。

**备份**：卡片原始文件仍在 `1900ab1` 之前的客户端仓库历史里；本仓库上一个提交 `2cab363` 可回滚。

## 2026-12-10 15:31 删掉全部 34 个自定义服务，命令直接走 notify（2026.12.10.5）

**原因（用户）**：服务是多余的一层，直接删。

**核查依据**：HA 2024 之后的 `mobile_app/notify.py`，客户端只要建好了本地推送通道（本桌面端就是用 `mobile_app/push_notification_channel` 建的长连接），notify 会直接 `push_channel.async_send_notification()` 走这条 websocket 下发，没有 HTTP POST；而且通道不存在时会直接抛 `HomeAssistantError`。所以最初「离线也静默成功」的理由已经不成立了，服务层剩下的只是参数便利。

**改动**：
- 删除 `services.py`、`services.yaml`，`__init__.py` 不再注册任何服务；`device.py` 删掉不再使用的 `resolve_device()`。
- 面板改为 `notify.send_message(entity_id=配对的 notify 实体, message=命令名, title=参数串)`，命令名和参数格式与 `commands.md` 一字不差。
- 按钮实体本来就走 `device.async_send()`，不受影响，功能不变。
- 面板读取在线传感器上的 `notify_entity` 属性拿目标实体，前端不硬编码任何实体 ID。

**验证**：`python -m py_compile` 7 个文件通过、`node --check` 通过；全仓库已无 `async_register_services` / `resolve_device` / `ha_windows.*` 服务调用残留。

**备份**：上一提交 `1900ab1` 可回滚（服务层完整保留在那个提交里）。

## 2026-12-10 15:19 前端注册拆成三步独立标志位，多条目不再重复注册（2026.12.10.4）

**原因（用户）**：添加多个条目时，JS 会不会被重复注册。

**排查结果**：原来前端注册挂在 `_async_setup_once` 里，由 `hass.data[DOMAIN]` 一次判重，多条目本身不会重复。但存在一个漏洞：删掉**最后一个**条目时面板会被摘掉，`hass.data[DOMAIN]` 却还留着（空 registry），此后重新添加条目 `_async_setup_once` 直接 return，面板就再也回不来了，只能重启 HA。

**改动**：
- 前端注册拆成 `STATIC_FLAG`（静态路径）/ `JS_FLAG`（`add_extra_js_url`）/ `PANEL_FLAG`（侧栏面板）三个独立标志，各自只执行一次。
- `async_setup_entry` 里补一次 `_async_register_frontend`，条目重加时面板能自动回来；静态路径和 JS 注入仍只做一次，不会重复加载。
- 面板注册外面包 try/except，已存在时降级为 debug 日志而不是抛错。

**验证**：`python -m py_compile __init__.py` 通过；三个标志位均有置位与判重。

**备份**：上一提交 `8190fe8` 可回滚。

## 2026-12-10 15:18 删掉自定义 websocket 接口，面板自己算设备与在线（2026.12.10.3）

**原因（用户）**：`ha_windows/devices`、`ha_windows/command` 是多余的一层——面板本来就能从前端数据算出来，而且 `command` 接受任意命令字符串，绕过了服务层白名单（等于任何登录用户都能发 `system.shutdown`）。

**改动**：
- 删除 `websocket_api.py`，`__init__.py` 不再注册 ws 命令。
- 面板改为纯前端推导：设备 = `hass.entities` 里 `platform === "ha_windows"` 的实体按 `device_id` 分组；在线 = 该设备下 `device_class = connectivity` 传感器的状态（这个状态本来就是后端 `device.async_refresh()` 算的，两边同一口径）。清单每 5 秒最多重建一次，在线状态在每次 `hass` 更新时增量同步。
- 下发改为 `hass.callService("ha_windows", <服务名>, {entity_id, ...})`，走服务层白名单与参数校验，和自动化调用完全一致。

**验证**：`python -m py_compile` 通过、`node --check` 通过；全仓库已无 `websocket_api` / `ha_windows/command` / `ha_windows/devices` / `sendMessagePromise` 残留。

**备份**：上一提交 `2a65b3a` 可回滚。

## 2026-12-10 15:15 显示名改为 HomeAssistant桌面助手（2026.12.10.2）

**原因（用户）**：组件名称要叫「HomeAssistant桌面助手」，不用「家庭助理 Windows」。

**改动**：`manifest.json` 的 `name`、`hacs.json` 的 `name`、`translations/en.json` / `translations/zh-Hans.json` / `strings.json` 的 `title`、`README.md` 标题，全部统一为 `HomeAssistant桌面助手`。集成域名 `ha_windows` 保持不变（服务名 `ha_windows.*`、前端路径 `/ha_windows/`、websocket 命令都挂在域名上，改名会全体连带）。

**验证**：全仓库 grep 已无「家庭助理」字样；JSON 全部可解析。

**备份**：上一提交 `9eac534` 可回滚。

## 2026-12-10 15:04 按桌面端现有逻辑重建整个集成（2026.12.10.1）

**原因（用户）**：之前的功能全部删除，一切以现有逻辑为主——旧 exe 那套（websocket 上报、云音乐播放器、相机、磁贴、cmd 走私）与现在的 HomeAssistantDesktop 完全无关，留着只会让组件和客户端各说各话。

**删除**：`ha_windows.py`（websocket `ha_windows_server` + `bus.fire` 下行）、`media_player.py`（云音乐播放器）、`camera.py`、`sensor.py`（事件/键盘传感器）、`number.py`、`text.py`、`manifest.py`，以及 `services.yaml` 里 `cmd/start/shutdown/tts/update_tile/clear_tile/mouse_click(click=…)` 等旧服务。

**新模型**：一个条目 = 一台桌面端，字段只有 `device_id` + `notify_entity`；`config_flow` 直接选设备（按 mobile_app 过滤）并自动配对通知实体，不再手填 `dev_id`。下行统一走 `notify.send_message`（`message` = 命令名，`title` = 参数），与桌面端 `NotificationService` 既有约定一致，客户端零改动。

**新增文件**：
- `device.py`：设备运行期对象，负责在线判定（该设备下任意实体 3 分钟内更新过 = 在线）与命令下发（离线直接抛 `HomeAssistantError`，因为 notify 对离线设备照样返回成功）
- `services.py`：34 个服务（覆盖桌面端 44 条命令，点击/双击三键合并为 `button` 字段）
- `entity.py`、`button.py`（12 个按钮）、`binary_sensor.py`（在线传感器）
- `websocket_api.py`：`ha_windows/devices`、`ha_windows/command`，供前端面板使用
- `frontend/ha-windows-panel.js`：侧栏面板（触摸板 + 鼠标键 + 方向键 + 常用操作 + 文本输入）
- `translations/zh-Hans.json`

**自动注册**：`__init__.py` 里注册静态资源 + `add_extra_js_url` + `async_register_built_in_panel`，用户不需要手动加资源或加卡片。

**不暴露的能力**：截屏、屏幕分辨率、系统信息、鼠标坐标、窗口列表、剪贴板读取——客户端目前没有合法上行通道（`screenshot_result` 不是 mobile_app 合法类型，会被 HA 丢弃），等回传统一到 `fire_event` 再补。

**验证**：`python -m py_compile` 全部通过；`services.yaml` 与 `services.py` 服务名一一对应（34 / 34，无缺失无多余）；JSON/YAML 解析通过；旧 API（`hass.components`、`from .manifest import`）已无残留。

**备份**：旧实现完整保留在 `main` 分支，需要对比或回滚直接 `git checkout main`。