"""实体基类：所有实体都挂在桌面端自己注册的那台设备下。"""

from __future__ import annotations

from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity

from .const import DOMAIN
from .device import WindowsDevice


class HaWindowsEntity(Entity):
    """继承原设备的 device_info，不再自造一台设备。"""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(
        self,
        device: WindowsDevice,
        key: str,
        name: str,
        icon: str | None = None,
    ) -> None:
        super().__init__()
        self.device = device
        self._attr_unique_id = f"{device.device_id}_{key}"
        self._attr_name = name
        if icon:
            self._attr_icon = icon

    @property
    def device_info(self) -> DeviceInfo:
        identifiers = self.device.identifiers
        if identifiers:
            # 与原设备 identifiers 一致 → HA 会把实体合并到那台设备上
            return DeviceInfo(identifiers=identifiers)
        # 兜底：原设备已被删除时自己建一台，避免实体没有归属
        return DeviceInfo(
            identifiers={(DOMAIN, self.device.device_id)},
            name=self.device.name,
            manufacturer="shaonianzhentan",
            model="HomeAssistantDesktop",
        )

    @property
    def available(self) -> bool:
        return self.device.online

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            self.device.async_add_listener(self.async_write_ha_state)
        )
        self.device.async_refresh()