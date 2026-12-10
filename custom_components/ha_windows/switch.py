"""开关类控制：应用锁屏、系统锁屏、显示器。

状态一律读桌面端已上报的传感器，写操作发命令：
- 应用锁屏（自绘全屏锁）→ 会话状态属性 `is_custom_locked`，写 `lock.lock` / `lock.unlock`
- 系统锁屏（Win+L 那种）→ 会话状态属性 `is_locked`，只能写 `screen.windows_lock`；
  解除必须用 Windows 凭据，客户端没有也不该有这条通道
- 显示器 → `on` / `off`，写 `screen.on` / `screen.off`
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
            WindowsLockSwitch(device),
            WindowsSystemLockSwitch(device),
            WindowsDisplaySwitch(device),
        ],
        update_before_add=False,
    )


class WindowsLockSwitch(BoundEntity, SwitchEntity):
    """应用锁屏：自绘的全屏锁，可用命令解开。"""

    SOURCES = {"session": SOURCE_SESSION}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "lock", "应用锁屏", "mdi:lock")

    @property
    def is_on(self) -> bool:
        return bool(self.source_attr("session", "is_custom_locked"))

    async def async_turn_on(self, **kwargs) -> None:
        # 没设过锁屏密码时客户端会忽略这条命令，开关会自己弹回去
        await self.device.async_send("lock.lock")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("lock.unlock")


class WindowsSystemLockSwitch(BoundEntity, SwitchEntity):
    """系统锁屏：Windows 自己的登录锁，只能锁、不能远程解。"""

    SOURCES = {"session": SOURCE_SESSION}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "system_lock", "系统锁屏", "mdi:lock-alert")

    @property
    def is_on(self) -> bool:
        return bool(self.source_attr("session", "is_locked"))

    async def async_turn_on(self, **kwargs) -> None:
        await self.device.async_send("screen.windows_lock")

    async def async_turn_off(self, **kwargs) -> None:
        raise HomeAssistantError(
            "系统锁屏不能远程解除：那条路上只有 Windows 登录界面，"
            "要解锁得在机器前输入凭据。需要可远程解的锁请用「应用锁屏」"
        )


class WindowsDisplaySwitch(BoundEntity, SwitchEntity):
    """显示器开关：开 = 屏幕亮着。"""

    SOURCES = {"display": SOURCE_DISPLAY}

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "display", "屏幕", "mdi:monitor")

    @property
    def is_on(self) -> bool:
        return self.source_value("display") == "on"

    async def async_turn_on(self, **kwargs) -> None:
        await self.device.async_send("screen.on")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("screen.off")