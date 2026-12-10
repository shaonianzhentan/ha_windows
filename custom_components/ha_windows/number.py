"""音量控制：数字实体，值就是桌面端上报的系统音量。

写 → `audio.volume_set`（0-100）；读 → 桌面端 `desktop_audio` 传感器的 state。
反馈不是即时的：桌面端下一轮上报（约 30–60 秒）才会把新音量写回来。
"""

from __future__ import annotations

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import PERCENTAGE
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .binding import SOURCE_AUDIO, BoundEntity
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
    async_add_entities([WindowsVolumeNumber(device)], update_before_add=False)


class WindowsVolumeNumber(BoundEntity, NumberEntity):
    """系统音量：0–100，取整。"""

    SOURCE = SOURCE_AUDIO

    _attr_native_min_value = 0
    _attr_native_max_value = 100
    _attr_native_step = 1
    _attr_native_unit_of_measurement = PERCENTAGE
    _attr_mode = NumberMode.SLIDER

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "volume", "音量", "mdi:volume-high")

    @property
    def native_value(self) -> float | None:
        state = self.source_state
        if state is None:
            return None
        try:
            value = float(state.state)
        except (TypeError, ValueError):
            return None  # 客户端取不到音量时上报的是 unknown
        return max(0.0, min(100.0, value))

    async def async_set_native_value(self, value: float) -> None:
        await self.device.async_send("audio.volume_set", str(int(round(value))))