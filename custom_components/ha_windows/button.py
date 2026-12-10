"""操作按钮实体：一台设备一组，点一下就走命令通道下发。"""

from __future__ import annotations

import logging

from homeassistant.components.button import ButtonEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .device import WindowsDevice
from .entity import HaWindowsEntity

_LOGGER = logging.getLogger(__name__)

# (key, 名称, 图标, 命令, 参数)
BUTTONS: list[tuple[str, str, str, str, str]] = [
    ("lock_lock", "锁屏", "mdi:lock", "lock.lock", ""),
    ("lock_unlock", "解锁", "mdi:lock-open-variant", "lock.unlock", ""),
    # 系统锁是单向的（LockWorkStation 只锁不解，锁上后命令通道就断了），只能做成按钮
    ("system_windows_lock", "锁定系统", "mdi:lock-alert", "screen.windows_lock", ""),
    ("screen_off", "熄屏", "mdi:monitor-off", "screen.off", ""),
    ("screen_on", "亮屏", "mdi:monitor-eye", "screen.on", ""),
    ("volume_mute", "静音", "mdi:volume-mute", "audio.mute", "true"),
    ("media_play_pause", "播放暂停", "mdi:play-pause", "media.play_pause", ""),
    ("media_prev", "上一曲", "mdi:skip-previous", "media.prev", ""),
    ("media_next", "下一曲", "mdi:skip-next", "media.next", ""),
    ("system_sleep", "休眠", "mdi:sleep", "system.sleep", ""),
    ("system_restart", "重启", "mdi:restart", "system.restart", ""),
    ("system_shutdown", "关机", "mdi:power", "system.shutdown", ""),
    ("lock_status", "上报锁屏状态", "mdi:sync", "lock.status", ""),
]


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    device: WindowsDevice = hass.data[DOMAIN].get(entry.data["device_id"])
    if device is None:
        return
    async_add_entities(
        [WindowsCommandButton(device, *spec) for spec in BUTTONS],
        update_before_add=False,
    )


class WindowsCommandButton(HaWindowsEntity, ButtonEntity):
    """一条固定命令对应一个按钮。"""

    def __init__(
        self,
        device: WindowsDevice,
        key: str,
        name: str,
        icon: str,
        cmd: str,
        params: str,
    ) -> None:
        super().__init__(device, key, name, icon)
        self._cmd = cmd
        self._params = params

    async def async_press(self) -> None:
        await self.device.async_send(self._cmd, self._params)