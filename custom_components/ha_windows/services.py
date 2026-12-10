"""服务层：HA 原生服务 → 桌面端命令串。

约定（桌面端 NotificationService 既有逻辑，本集成不做改动）：
    notify.send_message(entity_id=notify实体, message=命令名, title=参数)
参数是逗号分隔字符串，例如鼠标绝对移动 "100,200"、组合键 "ctrl,c"。

这里只做三件事：参数校验、拼串、按设备下发。命令名的唯一来源是
HomeAssistantDesktop/docs/commands.md，改命令必须同步那边。
"""

from __future__ import annotations

import logging
from typing import Any, Callable

import voluptuous as vol

from homeassistant.core import HomeAssistant, ServiceCall, callback
import homeassistant.helpers.config_validation as cv

from .const import DOMAIN
from .device import WindowsDevice, resolve_device

_LOGGER = logging.getLogger(__name__)

MOUSE_BUTTONS = ["left", "right", "middle"]

# 每个服务：schema + 「把调用数据拼成 (命令名, 参数串)」的构造函数
ServiceBuilder = Callable[[dict[str, Any]], tuple[str, str]]


def _schema(**fields: Any) -> vol.Schema:
    return vol.Schema(
        {vol.Required("entity_id"): cv.entity_id, **fields},
        extra=vol.ALLOW_EXTRA,
    )


def _xy(data: dict[str, Any]) -> str:
    return f"{data['x']},{data['y']}"


def _xy_optional(data: dict[str, Any]) -> str:
    """点击类命令的坐标可选：两个都没给就发空串（点在当前指针位置）。"""
    if "x" in data and "y" in data:
        return f"{data['x']},{data['y']}"
    return ""


def _button(data: dict[str, Any]) -> str:
    return data.get("button", "left")


SERVICES: dict[str, tuple[vol.Schema, ServiceBuilder]] = {
    # ------------------------------------------------------------------ 鼠标
    "mouse_move": (
        _schema(
            **{
                vol.Required("x"): vol.Coerce(int),
                vol.Required("y"): vol.Coerce(int),
            }
        ),
        lambda d: ("mouse.move", _xy(d)),
    ),
    "mouse_move_relative": (
        _schema(
            **{
                vol.Required("dx"): vol.Coerce(int),
                vol.Required("dy"): vol.Coerce(int),
            }
        ),
        lambda d: ("mouse.move_relative", f"{d['dx']},{d['dy']}"),
    ),
    "mouse_click": (
        _schema(
            **{
                vol.Optional("button", default="left"): vol.In(MOUSE_BUTTONS),
                vol.Optional("x"): vol.Coerce(int),
                vol.Optional("y"): vol.Coerce(int),
            }
        ),
        lambda d: (f"mouse.click_{_button(d)}", _xy_optional(d)),
    ),
    "mouse_dblclick": (
        _schema(
            **{
                vol.Optional("button", default="left"): vol.In(MOUSE_BUTTONS),
                vol.Optional("x"): vol.Coerce(int),
                vol.Optional("y"): vol.Coerce(int),
            }
        ),
        lambda d: (f"mouse.dblclick_{_button(d)}", _xy_optional(d)),
    ),
    "mouse_scroll": (
        _schema(**{vol.Required("delta"): vol.Coerce(int)}),
        lambda d: ("mouse.scroll", str(d["delta"])),
    ),
    "mouse_down": (
        _schema(**{vol.Optional("button", default="left"): vol.In(MOUSE_BUTTONS)}),
        lambda d: ("mouse.down", _button(d)),
    ),
    "mouse_up": (
        _schema(**{vol.Optional("button", default="left"): vol.In(MOUSE_BUTTONS)}),
        lambda d: ("mouse.up", _button(d)),
    ),
    # ------------------------------------------------------------------ 键盘
    "keyboard_type": (
        _schema(**{vol.Required("text"): cv.string}),
        lambda d: ("keyboard.type", d["text"]),
    ),
    "keyboard_key": (
        _schema(**{vol.Required("key"): cv.string}),
        lambda d: ("keyboard.key", d["key"]),
    ),
    "keyboard_hotkey": (
        _schema(**{vol.Required("keys"): vol.All(cv.ensure_list, [cv.string])}),
        lambda d: ("keyboard.hotkey", ",".join(d["keys"])),
    ),
    # ------------------------------------------------------------------ 屏幕
    "screen_off": (_schema(), lambda d: ("screen.off", "")),
    "screen_on": (_schema(), lambda d: ("screen.on", "")),
    "screen_lock": (_schema(), lambda d: ("screen.lock", "")),
    "windows_lock": (_schema(), lambda d: ("screen.windows_lock", "")),
    # ------------------------------------------------------------------ 锁屏
    "lock_lock": (_schema(), lambda d: ("lock.lock", "")),
    "lock_unlock": (_schema(), lambda d: ("lock.unlock", "")),
    "lock_status": (_schema(), lambda d: ("lock.status", "")),
    "lock_set_password": (
        _schema(**{vol.Required("password"): cv.string}),
        lambda d: ("lock.set_password", d["password"]),
    ),
    # ------------------------------------------------------------------ 音量
    "volume_set": (
        _schema(**{vol.Required("level"): vol.All(vol.Coerce(int), vol.Range(min=0, max=100))}),
        lambda d: ("audio.volume_set", str(d["level"])),
    ),
    "volume_up": (_schema(), lambda d: ("audio.volume_up", "")),
    "volume_down": (_schema(), lambda d: ("audio.volume_down", "")),
    "volume_mute": (
        _schema(**{vol.Required("mute"): cv.boolean}),
        lambda d: ("audio.mute", "true" if d["mute"] else "false"),
    ),
    # ------------------------------------------------------------------ 电源
    "system_shutdown": (_schema(), lambda d: ("system.shutdown", "")),
    "system_restart": (_schema(), lambda d: ("system.restart", "")),
    "system_sleep": (_schema(), lambda d: ("system.sleep", "")),
    # ------------------------------------------------------------------ 应用
    "app_launch": (
        _schema(**{vol.Required("path"): cv.string}),
        lambda d: ("app.launch", d["path"]),
    ),
    "app_open_url": (
        _schema(**{vol.Required("url"): cv.string}),
        lambda d: ("app.open_url", d["url"]),
    ),
    "app_window_focus": (
        _schema(**{vol.Required("title"): cv.string}),
        lambda d: ("app.window_focus", d["title"]),
    ),
    # ------------------------------------------------------------------ 媒体
    "media_play_pause": (_schema(), lambda d: ("media.play_pause", "")),
    "media_next": (_schema(), lambda d: ("media.next", "")),
    "media_prev": (_schema(), lambda d: ("media.prev", "")),
    # ------------------------------------------------------------------ 语音
    "tts_speak": (
        _schema(**{vol.Required("text"): cv.string}),
        lambda d: ("tts.speak", d["text"]),
    ),
    "tts_stop": (_schema(), lambda d: ("tts.stop", "")),
    # ------------------------------------------------------------------ 剪贴板
    "clipboard_set": (
        _schema(**{vol.Required("text"): cv.string}),
        lambda d: ("clipboard.set", d["text"]),
    ),
}


def _handler(hass: HomeAssistant, builder: ServiceBuilder) -> Callable:
    async def _run(call: ServiceCall) -> None:
        device: WindowsDevice = resolve_device(hass, call.data.get("entity_id"))
        cmd, params = builder(dict(call.data))
        await device.async_send(cmd, params)

    return _run


@callback
def async_register_services(hass: HomeAssistant) -> None:
    for name, (schema, builder) in SERVICES.items():
        hass.services.async_register(
            DOMAIN, name, _handler(hass, builder), schema=schema
        )


@callback
def async_unregister_services(hass: HomeAssistant) -> None:
    for name in SERVICES:
        if hass.services.has_service(DOMAIN, name):
            hass.services.async_remove(DOMAIN, name)