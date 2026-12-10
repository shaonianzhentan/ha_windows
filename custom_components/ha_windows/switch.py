"""开关类控制：屏幕锁（应用层）、系统锁、显示器。

两把锁按「谁盖住了机器」来分，名字跟命令族对齐：
- 屏幕锁 = `screen.lock` 那一层：桌面端自己画的全屏遮盖（应用层），可远程解 → `lock.lock` / `lock.unlock`
- 系统锁 = `screen.windows_lock` 那一层：Windows 登录锁（系统层），只能锁不能远程解
状态分别读会话传感器的 `is_custom_locked` / `is_locked`。
显示器亮灭是另一件事，写 `screen.on` / `screen.off`。
"""

from __future__ import annotations

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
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
            WindowsSystemLockSwitch(device),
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

    async def async_turn_on(self, **kwargs) -> None:
        # 没设过锁屏密码时客户端会忽略这条命令，开关会自己弹回去
        await self.device.async_send("lock.lock")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("lock.unlock")


class WindowsSystemLockSwitch(BoundEntity, SwitchEntity):
    """系统锁：Windows 登录锁，只能锁、不能远程解。"""

    SOURCES = {"session": SOURCE_SESSION}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "system_lock", "系统锁", "mdi:lock-alert")

    @property
    def is_on(self) -> bool:
        return bool(self.source_attr("session", "is_locked"))

    async def async_turn_on(self, **kwargs) -> None:
        await self.device.async_send("screen.windows_lock")

    async def async_turn_off(self, **kwargs) -> None:
        raise HomeAssistantError(
            "系统锁不能远程解除：那条路上只有 Windows 登录界面，"
            "要解锁得在机器前输入凭据。需要可远程解的锁请用「屏幕锁」"
        )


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