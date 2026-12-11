"""媒体播放器：一台 Windows 桌面端的全部控制，只挂这一个实体。

不是真的播放器，而是一个控制面板式的映射：
- 音量 = 系统音量（`desktop_audio`），拖动发 `audio.volume_set`，加减发 `volume_up/down`
- 媒体键（播放暂停 / 上一曲 / 下一曲）= 系统媒体键，发 `media.play_pause` / `media.prev` / `media.next`
- 标题 = 当前活动窗口（`desktop_active_window`）
- 开关 = **屏幕锁**（应用层，`screen.lock` / `screen.unlock`），不是系统锁：
  系统锁一锁上，前面只剩 Windows 登录界面，卡片再也点不动，所以开关只挂可远程解的这层
- 状态 = 屏幕锁生效 → off（锁住）；否则 on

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
    """系统音量 + 活动窗口 + 屏幕锁的合成视图。"""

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
        | MediaPlayerEntityFeature.PLAY
        | MediaPlayerEntityFeature.PAUSE
        | MediaPlayerEntityFeature.PREVIOUS_TRACK
        | MediaPlayerEntityFeature.NEXT_TRACK
    )

    def __init__(self, device: WindowsDevice) -> None:
        super().__init__(device, "media", "媒体", "mdi:monitor-speaker")

    # ---------------------------------------------------------------- 状态

    @property
    def _screen_locked(self) -> bool:
        return bool(self.source_attr("session", "is_custom_locked"))

    @property
    def state(self) -> MediaPlayerState:
        # 开关就是屏幕锁：锁着 = off，开着 = on
        return MediaPlayerState.OFF if self._screen_locked else MediaPlayerState.ON

    @property
    def media_title(self) -> str | None:
        # 锁着的时候屏幕上是什么，对用户没有意义
        if self._screen_locked:
            return None
        value = self.source_value("window")
        return value or None

    @property
    def extra_state_attributes(self) -> dict:
        return {
            "screen_locked": self._screen_locked,
            "system_locked": bool(self.source_attr("session", "is_locked")),
            "lock_reason": self.source_attr("session", "custom_lock_reason"),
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

    # ---------------------------------------------------------------- 媒体键（系统媒体键，作用于当前前台播放器）

    # 客户端只有一个 `media.play_pause` 开关命令，没有独立的 play / pause。
    # 所以 HA 的 play / pause / play_pause 三个服务都发同一条，实际效果都是切换。
    async def async_media_play(self) -> None:
        await self.device.async_send("media.play_pause")

    async def async_media_pause(self) -> None:
        await self.device.async_send("media.play_pause")

    async def async_media_play_pause(self) -> None:
        await self.device.async_send("media.play_pause")

    async def async_media_next_track(self) -> None:
        await self.device.async_send("media.next")

    async def async_media_previous_track(self) -> None:
        await self.device.async_send("media.prev")

    # ---------------------------------------------------------------- 开关（= 屏幕锁）

    async def async_turn_on(self) -> None:
        """开 = 解除屏幕锁（应用层那层遮盖）。"""
        await self.device.async_send("screen.unlock")

    async def async_turn_off(self) -> None:
        """关 = 上屏幕锁（没设过锁屏密码时客户端会忽略，按钮会弹回）。"""
        await self.device.async_send("screen.lock")