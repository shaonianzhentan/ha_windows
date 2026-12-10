"""在线状态传感器：把"设备在不在线"显式化，方便自动化做前置条件。"""

from __future__ import annotations

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .device import WindowsDevice
from .entity import HaWindowsEntity


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    device: WindowsDevice = hass.data[DOMAIN].get(entry.data["device_id"])
    if device is None:
        return
    async_add_entities([WindowsOnlineSensor(device)], update_before_add=False)


class WindowsOnlineSensor(HaWindowsEntity, BinarySensorEntity):
    """该设备下任一实体在判定窗口内更新过，即视为在线。"""

    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "online", "在线", "mdi:check-network-outline")

    @property
    def is_on(self) -> bool:
        return self.device.online

    @property
    def available(self) -> bool:
        # 在线传感器自己永远可用，否则离线时连它的状态都读不到
        return True

    @property
    def extra_state_attributes(self) -> dict:
        last_seen = self.device.last_seen
        return {
            "last_seen": last_seen.isoformat() if last_seen else None,
            # 运行时解析出来的命令入口，设备改名后会跟着变
            "notify_entity": self.device.notify_entity or "",
            "device_id": self.device.device_id,
        }