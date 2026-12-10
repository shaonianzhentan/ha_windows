"""媒体播放器：把一台 Windows 桌面端当「媒体设备」挂到 HA 里。

不是真的播放器，而是一个控制面板式的映射：
- 音量 = 系统音量（`desktop_audio`），拖动发 `audio.volume_set`
- 标题 = 当前活动窗口（`desktop_active_window`）
- 开关 = 屏幕亮灭（`screen.on` / `screen.off`）
- 状态 = 屏幕灭 → off；锁屏（系统锁屏或应用锁屏）→ idle；否则 on

为什么状态用 on 而不是 playing：桌面端没有真实的播放状态上报，
标成 playing 只是好看，会和实际不符；要真的有播放状态得客户端补一个媒体会话传感器。
"""

from __future__ import annotations

from homeassistant.components.media_player import (
    MediaPlayerDeviceClass,
    MediaPlayerEntity,
    MediaPlayerEntityFeature,
    MediaPlayerState,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .binding import (
    SOURCE_ACTIVE_WINDOW,
    SOURCE_AUDIO,
    SOURCE_DISPLAY,
    SOURCE_SESSION,
    BoundEntity,
)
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
    async_add_entities([WindowsMediaPlayer(device)], update_before_add=False)


class WindowsMediaPlayer(BoundEntity, MediaPlayerEntity):
    """系统音量 + 活动窗口 + 屏幕开关的合成视图。"""

    SOURCES = {
        "audio": SOURCE_AUDIO,
        "window": SOURCE_ACTIVE_WINDOW,
        "display": SOURCE_DISPLAY,
        "session": SOURCE_SESSION,
    }

    _attr_device_class = MediaPlayerDeviceClass.SPEAKER
    _attr_supported_features = (
        MediaPlayerEntityFeature.TURN_ON
        | MediaPlayerEntityFeature.TURN_OFF
        | MediaPlayerEntityFeature.VOLUME_SET
        | MediaPlayerEntityFeature.VOLUME_STEP
    )

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "media", "媒体", "mdi:monitor-speaker")

    # ---------------------------------------------------------------- 状态

    @property
    def state(self) -> MediaPlayerState:
        if self.source_value("display") == "off":
            return MediaPlayerState.OFF
        if self.source_attr("session", "is_locked") or self.source_attr(
            "session", "is_custom_locked"
        ):
            return MediaPlayerState.IDLE
        return MediaPlayerState.ON

    @property
    def media_title(self) -> str | None:
        value = self.source_value("window")
        return value or None

    @property
    def extra_state_attributes(self) -> dict:
        return {
            "app_locked": bool(self.source_attr("session", "is_custom_locked")),
            "system_locked": bool(self.source_attr("session", "is_locked")),
            "display_on": self.source_value("display") == "on",
            "running_apps_count": self.source_attr("window", "running_apps_count"),
            "volume_entity": self.source_entity("audio"),
            "window_entity": self.source_entity("window"),
        }

    # ---------------------------------------------------------------- 音量

    @property
    def volume_level(self) -> float | None:
        try:
            value = float(self.source_value("audio"))
        except (TypeError, ValueError):
            return None
        return max(0.0, min(1.0, value / 100))

    async def async_set_volume_level(self, volume: float) -> None:
        await self.device.async_send(
            "audio.volume_set", str(int(round(volume * 100)))
        )

    async def async_volume_up(self) -> None:
        await self.device.async_send("audio.volume_up")

    async def async_volume_down(self) -> None:
        await self.device.async_send("audio.volume_down")

    # ---------------------------------------------------------------- 开关（= 屏幕）

    async def async_turn_on(self) -> None:
        await self.device.async_send("screen.on")

    async def async_turn_off(self) -> None:
        await self.device.async_send("screen.off")