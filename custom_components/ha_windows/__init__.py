"""ha_windows：把 HomeAssistant 桌面端（Windows）的操作能力暴露成 HA 原生服务。

本集成不做设备接入——桌面端自己就是一个标准 mobile_app 设备（传感器、notify 实体、
事件上行都由它负责）。这里只补两件事：

1. 操作 API：44 条命令 → 原生服务 + 按钮实体，参数校验交给 HA；
2. 在线判定：notify 对离线设备照样返回成功，所以发命令前必须由这里拦住。
"""

from __future__ import annotations

import logging
from pathlib import Path

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    CONF_DEVICE_ID,
    CONF_NOTIFY_ENTITY,
    DOMAIN,
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_JS_FILENAME,
    PANEL_JS_URL,
    PANEL_TITLE,
    PANEL_URL_PATH,
    PLATFORMS,
)
from .device import DeviceRegistry, WindowsDevice
from .services import async_register_services

_LOGGER = logging.getLogger(__name__)

STATIC_FLAG = f"{DOMAIN}_static_ready"
JS_FLAG = f"{DOMAIN}_js_ready"
PANEL_FLAG = f"{DOMAIN}_panel_ready"


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    await _async_setup_once(hass)
    return True


async def _async_setup_once(hass: HomeAssistant) -> None:
    """服务与前端资源只注册一次（多个条目共用）。

    纯 config-entry 集成不一定会走到 async_setup（没有 YAML 配置段），
    所以入口里也要调一次。
    """
    if hass.data.get(DOMAIN) is not None:
        return

    hass.data[DOMAIN] = DeviceRegistry(hass)
    async_register_services(hass)
    await _async_register_frontend(hass)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    await _async_setup_once(hass)
    # 面板可能在上一次「删掉全部条目」时被摘掉，这里按条目补回（内部有标志位，不会重复注册 JS）
    await _async_register_frontend(hass)
    registry: DeviceRegistry = hass.data[DOMAIN]

    device = WindowsDevice(
        hass,
        entry.entry_id,
        entry.data[CONF_DEVICE_ID],
        entry.data[CONF_NOTIFY_ENTITY],
    )
    registry.async_add(device)
    await registry.async_start()

    if hass.states.get(device.notify_entity) is None:
        _LOGGER.warning(
            "%s 的通知实体 %s 当前不存在，命令会一直提示离线",
            device.name,
            device.notify_entity,
        )

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_update_listener))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        registry: DeviceRegistry = hass.data[DOMAIN]
        registry.async_remove(entry.data[CONF_DEVICE_ID])
        if not registry.devices:
            registry.async_stop()
    return unloaded


async def _async_update_listener(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


# --------------------------------------------------------------------- 前端资源


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """自动注册卡片 JS 和侧栏面板，用户不需要手动加资源或加卡片。

    三步各自带标志位，多个配置条目、条目增删重载都只会真正执行一次：
    静态路径一次、注入到 index.html 的 extra_js_url 一次、侧栏面板一次。
    """
    if hass.data.get(PANEL_FLAG):
        return

    js_path = Path(__file__).parent / "frontend" / PANEL_JS_FILENAME
    if not js_path.is_file():
        _LOGGER.error("前端资源缺失：%s", js_path)
        return

    try:
        from homeassistant.components import frontend
        from homeassistant.components.http import StaticPathConfig
    except ImportError:  # pragma: no cover - 极端裁剪环境
        _LOGGER.warning("前端组件不可用，跳过卡片注册")
        return

    if not hass.data.get(STATIC_FLAG):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(PANEL_JS_URL, str(js_path), False)]
        )
        hass.data[STATIC_FLAG] = True

    if not hass.data.get(JS_FLAG):
        frontend.add_extra_js_url(hass, PANEL_JS_URL)
        hass.data[JS_FLAG] = True

    try:
        frontend.async_register_built_in_panel(
            hass,
            component_name="custom",
            sidebar_title=PANEL_TITLE,
            sidebar_icon=PANEL_ICON,
            frontend_url_path=PANEL_URL_PATH,
            config={
                "_panel_custom": {
                    "name": PANEL_ELEMENT,
                    "module_url": PANEL_JS_URL,
                }
            },
            require_admin=False,
        )
    except Exception as err:  # noqa: BLE001 - 面板已存在时忽略即可
        _LOGGER.debug("侧栏面板已存在，跳过注册：%s", err)
    hass.data[PANEL_FLAG] = True
    _LOGGER.debug("已注册侧栏面板 %s（%s）", PANEL_URL_PATH, PANEL_JS_URL)


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """最后一个条目被删除时，把侧栏面板一起摘掉。"""
    registry: DeviceRegistry | None = hass.data.get(DOMAIN)
    if registry is not None and registry.devices:
        return

    if not hass.data.get(PANEL_FLAG):
        return

    from homeassistant.components import frontend

    try:
        frontend.async_remove_panel(hass, PANEL_URL_PATH)
    except Exception as err:  # noqa: BLE001 - 面板已不存在时无需处理
        _LOGGER.debug("移除面板失败（可忽略）：%s", err)
    hass.data[PANEL_FLAG] = False