"""开关类控制：锁屏、显示器。

状态一律读桌面端已上报的传感器，写操作发命令：
- 锁屏：会话状态 `locked`（系统锁屏和自绘锁屏都算）→ `lock.lock` / `lock.unlock`
- 显示器：`on` / `off` → `screen.on` / `screen.off`
"""

from __future__ import annotations

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .binding import SOURCE_DISPLAY, SOURCE_SESSION, BoundEntity
from .const import DOMAIN
from .device import WindowsDevice


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    device: WindowsDevice = hass.data[DOMAIN].get(entry.data["device_id"])
    if device is None:
        return
    async_add_entities(
        [WindowsLockSwitch(device), WindowsDisplaySwitch(device)],
        update_before_add=False,
    )


class WindowsLockSwitch(BoundEntity, SwitchEntity):
    """锁屏开关：开 = 会话处于锁定状态。"""

    SOURCE = SOURCE_SESSION

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "lock", "锁屏", "mdi:lock")

    @property
    def is_on(self) -> bool:
        state = self.source_state
        # 会话状态取值：active / idle / locked / shutting_down
        return state is not None and state.state == "locked"

    async def async_turn_on(self, **kwargs) -> None:
        # 需要先在桌面端设过锁屏密码，否则客户端会直接忽略这条命令
        await self.device.async_send("lock.lock")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("lock.unlock")


class WindowsDisplaySwitch(BoundEntity, SwitchEntity):
    """显示器开关：开 = 屏幕亮着。"""

    SOURCE = SOURCE_DISPLAY

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "display", "屏幕", "mdi:monitor")

    @property
    def is_on(self) -> bool:
        state = self.source_state
        return state is not None and state.state == "on"

    async def async_turn_on(self, **kwargs) -> None:
        await self.device.async_send("screen.on")

    async def async_turn_off(self, **kwargs) -> None:
        await self.device.async_send("screen.off")