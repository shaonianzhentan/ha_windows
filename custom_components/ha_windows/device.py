"""设备模型：一台 Windows 桌面端在 HA 侧的运行期对象。

本集成不做设备接入（桌面端本身就是标准的 mobile_app 设备，传感器由它自己注册），
这里只维护两件事：
1. 云端 → 设备的命令通道（notify.send_message）；
2. 设备是否在线（看该设备下有没有实体在最近窗口内更新过）。
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

from .const import DOMAIN, ONLINE_WINDOW

_LOGGER = logging.getLogger(__name__)


class WindowsDevice:
    """一台已关联的 Windows 桌面端。"""

    def __init__(
        self,
        hass: HomeAssistant,
        entry_id: str,
        device_id: str,
        notify_entity: str,
    ) -> None:
        self.hass = hass
        self.entry_id = entry_id
        self.device_id = device_id
        self.notify_entity = notify_entity
        self.online = False
        self.last_seen: datetime | None = None
        self._listeners: list = []

    # ---------------------------------------------------------------- 基础信息

    @property
    def device_entry(self) -> dr.DeviceEntry | None:
        return dr.async_get(self.hass).async_get(self.device_id)

    @property
    def name(self) -> str:
        entry = self.device_entry
        if entry is not None:
            return entry.name_by_user or entry.name or self.device_id
        return self.device_id

    @property
    def identifiers(self) -> set[tuple[str, str]]:
        """沿用原设备的 identifiers，让本集成的实体挂在同一台设备下。"""
        entry = self.device_entry
        return set(entry.identifiers) if entry is not None else set()

    # ---------------------------------------------------------------- 在线判定

    def _device_entities(self) -> list[er.RegistryEntry]:
        registry = er.async_get(self.hass)
        return list(
            er.async_entries_for_device(
                registry, self.device_id, include_disabled_entities=False
            )
        )

    @callback
    def async_refresh(self) -> None:
        """按该设备下所有实体的最近更新时间判定在线。"""
        newest: datetime | None = None
        for entry in self._device_entities():
            state = self.hass.states.get(entry.entity_id)
            if state is None:
                continue
            if newest is None or state.last_updated > newest:
                newest = state.last_updated

        self.last_seen = newest
        online = (
            newest is not None
            and (datetime.now(timezone.utc) - newest) < ONLINE_WINDOW
        )
        if online != self.online:
            self.online = online
            _LOGGER.debug("%s 在线状态变为 %s", self.name, online)
            for listener in list(self._listeners):
                listener()

    @callback
    def async_add_listener(self, listener) -> callable:
        self._listeners.append(listener)

        @callback
        def remove() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return remove

    # ---------------------------------------------------------------- 命令下发

    async def async_send(self, cmd: str, params: str = "") -> None:
        """把一条命令发给桌面端。

        离线直接抛 HomeAssistantError：HA 的 notify 对离线设备照样返回成功、
        消息静默丢失，所以"能不能发"必须在这里拦，不能指望通道报错。
        """
        self.async_refresh()
        if not self.online:
            raise HomeAssistantError(
                f"{self.name} 当前不在线，命令 {cmd} 未发送"
            )

        state = self.hass.states.get(self.notify_entity)
        if state is None:
            raise HomeAssistantError(
                f"找不到通知实体 {self.notify_entity}，请在集成选项里重新选择"
            )

        await self.hass.services.async_call(
            "notify",
            "send_message",
            {"message": cmd, "title": params},
            target={"entity_id": self.notify_entity},
            blocking=True,
        )
        _LOGGER.debug("已下发命令 %s(%s) → %s", cmd, params, self.name)


class DeviceRegistry:
    """所有已关联设备的容器。"""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self.devices: dict[str, WindowsDevice] = {}
        self._remove_interval = None

    def async_add(self, device: WindowsDevice) -> None:
        self.devices[device.device_id] = device

    def async_remove(self, device_id: str) -> None:
        self.devices.pop(device_id, None)

    def get(self, device_id: str) -> WindowsDevice | None:
        return self.devices.get(device_id)

    async def async_start(self) -> None:
        from homeassistant.helpers.event import async_track_time_interval

        from .const import ONLINE_CHECK_INTERVAL

        if self._remove_interval is not None:
            return

        @callback
        def _tick(_now) -> None:
            for device in list(self.devices.values()):
                device.async_refresh()

        self._remove_interval = async_track_time_interval(
            self.hass, _tick, ONLINE_CHECK_INTERVAL
        )
        # 启动即算一次，避免刚加载时全部显示离线
        _tick(None)

    @callback
    def async_stop(self) -> None:
        if self._remove_interval is not None:
            self._remove_interval()
            self._remove_interval = None


def resolve_device(hass: HomeAssistant, entity_id: str | None) -> WindowsDevice:
    """由任意一个本集成实体反查它所属的设备。"""
    if not entity_id:
        raise HomeAssistantError("请选择一个 ha_windows 实体来指定目标设备")

    registry = er.async_get(hass)
    entry = registry.async_get(entity_id)
    registry_data: DeviceRegistry | None = hass.data.get(DOMAIN)
    if entry is not None and entry.device_id and registry_data is not None:
        device = registry_data.get(entry.device_id)
        if device is not None:
            return device

    raise HomeAssistantError(f"{entity_id} 不属于任何已配置的 Windows 设备")