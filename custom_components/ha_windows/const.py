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

# 前端资源：遥控卡片的唯一出处就在这里，集成负责托管与自动注册，
# 用户不需要手动拷 www、也不需要手动加资源。卡片代码改动必须在本仓库进行。
CARD_FILES: tuple[str, ...] = (
    "desktop-rtc-card.js",     # 远控卡片：P2P 优先 + HA 中转兜底
    "desktop-camera-card.js",  # 摄像头卡片
    "desktop-remote-card.js",  # 无线键鼠卡片（无画面）
    "desktop-stream-card.js",  # 老的监控卡（能力已并入 rtc，保留兼容）
    "tv-remote-card.js",       # Android TV 遥控卡（方向键长按连发）
)

# 加载顺序有讲究：rtc 与 camera 共用 desktop_rtc_signal / desktop_stream_frame 事件，
# 先注册 rtc，再用 stream 卡兜旧仪表盘配置
CARD_URL = f"/{DOMAIN}/{{filename}}"