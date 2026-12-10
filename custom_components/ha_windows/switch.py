"""开关类控制：屏幕锁（应用层）、显示器。

只放双向的东西：
- 屏幕锁 = 桌面端自己画的全屏遮盖（应用层），可远程解 → `screen.lock` / `screen.unlock`
- 显示器 = `screen.on` / `screen.off`

系统锁（`system.lock`，Windows 登录锁）是单向动作、锁上就解不回来，
做成开关必然点了没反应，所以它在 `button.py` 里作为一个按钮，不在这里。
"""

from __future__ import annotations

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .binding import SOURCE_DISPLAY, SOURCE_SESSION, BoundEntity
from .const import CONF_DEVICE_ID, DOMAIN
from .device import WindowsDevice


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    device: WindowsDevice = hass.data[DOMAIN].get(entry.data[CONF_DEVICE_ID])
    if device is None:
        return
    async_add_entities(
        [
            WindowsScreenLockSwitch(device),
            WindowsDisplaySwitch(device),
        ],
        update_before_add=False,
    )


class WindowsScreenLockSwitch(BoundEntity, SwitchEntity):
    """屏幕锁（应用层）：桌面端自绘的全屏遮盖，可远程解。"""

    SOURCES = {"session": SOURCE_SESSION}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "screen_lock", "屏幕锁", "mdi:lock-outline")

    @property
    def is_on(self) -> bool:
        return bool(self.source_attr("session", "is_custom_locked"))

    @property
    def extra_state_attributes(self) -> dict:
        # 只透传设备上报的值，插件自己不存任何状态
        return {
            "locked": bool(self.source_attr("session", "is_custom_locked")),
            "system_locked": bool(self.source_attr("session", "is_locked")),
            "lock_reason": self.source_attr("session", "custom_lock_reason"),
        }

    async def async_turn_on(self, **kwargs) -> None:
        # 没设过锁屏密码时客户端会忽略这条命令，开关会自己弹回去
        await self.device.async_send("screen.lock")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("screen.unlock")


class WindowsDisplaySwitch(BoundEntity, SwitchEntity):
    """显示器开关：开 = 屏幕亮着。"""

    SOURCES = {"display": SOURCE_DISPLAY}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "display", "显示器", "mdi:monitor")

    @property
    def is_on(self) -> bool:
        return self.source_value("display") == "on"

    async def async_turn_on(self, **kwargs) -> None:
        await self.device.async_send("screen.on")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("screen.off")