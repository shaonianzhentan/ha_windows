"""控制实体与桌面端已注册传感器之间的绑定。

桌面端自己注册了一批传感器（系统音量 / 会话状态 / 显示器 / 活动窗口 …），状态在 HA 里已经有了。
控制实体不重造状态，只做两件事：

1. 读：按设备实时找到那些来源实体，把它们的 state / attributes 翻译成自己的状态；
2. 写：调 `notify.send_message` 发命令，真正改状态的是桌面端，下一轮上报再回来。

所以设备改名、来源实体 ID 变化都不影响——每次都是现查。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from homeassistant.core import Event, HomeAssistant, State, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.event import async_track_state_change_event

from .device import WindowsDevice
from .entity import HaWindowsEntity

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class SourceSpec:
    """来源实体的识别方式：注册名（中文）或 unique_id 尾部。"""

    names: tuple[str, ...]
    unique_tails: tuple[str, ...]


SOURCE_AUDIO = SourceSpec(("系统音量",), ("desktop_audio",))
SOURCE_SESSION = SourceSpec(("会话状态",), ("desktop_session",))
SOURCE_DISPLAY = SourceSpec(("显示器",), ("desktop_display",))
SOURCE_ACTIVE_WINDOW = SourceSpec(("活动窗口",), ("desktop_active_window",))


def find_source(hass: HomeAssistant, device_id: str, spec: SourceSpec) -> str | None:
    """在这台设备下找来源实体。

    先认注册名（客户端 register_sensor 时的 Name），再退到 unique_id 尾部
    （客户端常量 desktop_audio / desktop_session / desktop_display / desktop_active_window）。
    """
    registry = er.async_get(hass)
    entries = er.async_entries_for_device(
        registry, device_id, include_disabled_entities=False
    )

    for entry in entries:
        if entry.domain == "sensor" and (entry.original_name or "") in spec.names:
            return entry.entity_id

    for entry in entries:
        if entry.domain != "sensor":
            continue
        unique_id = entry.unique_id or ""
        if any(
            unique_id.endswith(tail) or unique_id == tail for tail in spec.unique_tails
        ):
            return entry.entity_id

    return None


class BoundEntity(HaWindowsEntity):
    """状态来自桌面端的若干传感器，写操作走命令。

    `SOURCES` 的 key 由子类定义，取值时用同一个 key 拿状态。
    """

    SOURCES: dict[str, SourceSpec] = {}

    def __init__(
        self,
        device: WindowsDevice,
        key: str,
        name: str,
        icon: str | None = None,
    ) -> None:
        super().__init__(device, key, name, icon)
        self._sources: dict[str, str | None] = dict.fromkeys(self.SOURCES)
        self._unsub_state = None

    # ---------------------------------------------------------------- 来源解析

    def source_entity(self, key: str) -> str | None:
        return self._sources.get(key)

    def source_state(self, key: str) -> State | None:
        entity_id = self._sources.get(key)
        if entity_id is None:
            return None
        return self.hass.states.get(entity_id)

    def source_value(self, key: str) -> str | None:
        state = self.source_state(key)
        return None if state is None else state.state

    def source_attr(self, key: str, attribute: str):
        state = self.source_state(key)
        return None if state is None else state.attributes.get(attribute)

    @callback
    def _attach(self) -> None:
        """重新解析来源实体；解析结果有变化时重挂监听。"""
        resolved: dict[str, str | None] = {}
        for key, spec in self.SOURCES.items():
            resolved[key] = find_source(self.hass, self.device.device_id, spec)

        if resolved == self._sources:
            return

        self._sources = resolved

        if self._unsub_state is not None:
            self._unsub_state()
            self._unsub_state = None

        tracked = [entity_id for entity_id in resolved.values() if entity_id]
        if tracked:
            self._unsub_state = async_track_state_change_event(
                self.hass, tracked, self._handle_source_event
            )
        _LOGGER.debug("%s 的来源实体解析为 %s", self.entity_id, resolved)

    @callback
    def _handle_source_event(self, _event: Event) -> None:
        self.async_write_ha_state()

    @callback
    def _handle_registry_event(self, event: Event) -> None:
        """设备重命名、桌面端重新注册都会让来源实体换 ID，这里跟着重挂。"""
        if event.data.get("action") == "remove":
            return
        self._attach()

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._attach()
        self.async_on_remove(
            self.hass.bus.async_listen(
                er.EVENT_ENTITY_REGISTRY_UPDATED, self._handle_registry_event
            )
        )
        self.async_on_remove(self._detach)

    @callback
    def _detach(self) -> None:
        if self._unsub_state is not None:
            self._unsub_state()
            self._unsub_state = None

    @property
    def available(self) -> bool:
        # 来源传感器还没上报过时不要显示一个假状态
        if not self.device.online:
            return False
        return all(
            self.source_state(key) is not None for key in self.SOURCES
        )