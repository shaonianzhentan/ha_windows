"""ha_windows 常量。"""

from datetime import timedelta

DOMAIN = "ha_windows"

# 配置项：一个条目 = 一台 Windows 桌面端
CONF_DEVICE_ID = "device_id"
CONF_NOTIFY_ENTITY = "notify_entity"

# 平台清单：只有按钮和在线二进制传感器，传感器类实体全部由桌面端自己注册
PLATFORMS = ["button", "binary_sensor"]

# 在线判定窗口：桌面端的资源类传感器上报周期在 1 分钟内，留 3 倍余量
ONLINE_WINDOW = timedelta(minutes=3)

# 在线状态复查周期
ONLINE_CHECK_INTERVAL = timedelta(seconds=30)

# 前端资源：JS 与侧栏面板
PANEL_URL_PATH = "ha_windows"
PANEL_JS_FILENAME = "ha-windows-panel.js"
PANEL_JS_URL = f"/{DOMAIN}/{PANEL_JS_FILENAME}"
PANEL_ELEMENT = "ha-windows-panel"
PANEL_TITLE = "Windows 遥控"
PANEL_ICON = "mdi:monitor-dashboard"