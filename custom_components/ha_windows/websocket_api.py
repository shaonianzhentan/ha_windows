"""给侧栏面板用的 websocket 接口。

面板是 Web 组件，拿不到 Python 侧的条目数据，所以设备列表和命令下发都走这里：
    ha_windows/devices   → 设备清单（含在线状态）
    ha_windows/command   → 按 device_id 下发一条命令
"""

from __future__ import annotations

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError

from .const import DOMAIN
from .device import DeviceRegistry

WS_DEVICES = f"{DOMAIN}/devices"
WS_COMMAND = f"{DOMAIN}/command"


@callback
def async_register_websocket(hass: HomeAssistant) -> None:
    if hass.data.get(f"{DOMAIN}_ws_ready"):
        return
    websocket_api.async_register_command(hass, ws_devices)
    websocket_api.async_register_command(hass, ws_command)
    hass.data[f"{DOMAIN}_ws_ready"] = True


@websocket_api.websocket_command({vol.Required("type"): WS_DEVICES})
@callback
def ws_devices(hass: HomeAssistant, connection, msg) -> None:
    registry: DeviceRegistry | None = hass.data.get(DOMAIN)
    devices = []
    if registry is not None:
        for device in registry.devices.values():
            device.async_refresh()
            devices.append(
                {
                    "device_id": device.device_id,
                    "name": device.name,
                    "online": device.online,
                    "last_seen": device.last_seen.isoformat()
                    if device.last_seen
                    else None,
                    "notify_entity": device.notify_entity,
                }
            )
    connection.send_result(msg["id"], devices)


@websocket_api.websocket_command(
    {
        vol.Required("type"): WS_COMMAND,
        vol.Required("device_id"): str,
        vol.Required("cmd"): str,
        vol.Optional("params", default=""): str,
    }
)
@websocket_api.async_response
async def ws_command(hass: HomeAssistant, connection, msg) -> None:
    registry: DeviceRegistry | None = hass.data.get(DOMAIN)
    device = registry.get(msg["device_id"]) if registry else None
    if device is None:
        connection.send_error(msg["id"], "not_found", "该设备未在 ha_windows 中配置")
        return

    try:
        await device.async_send(msg["cmd"], msg.get("params", ""))
    except HomeAssistantError as err:
        connection.send_error(msg["id"], "command_failed", str(err))
        return

    connection.send_result(msg["id"], {"ok": True})