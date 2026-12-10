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
    CARD_FILES,
    CARD_URL,
    CONF_DEVICE_ID,
    CONF_NOTIFY_ENTITY,
    DOMAIN,
    PLATFORMS,
)
from .device import DeviceRegistry, WindowsDevice

_LOGGER = logging.getLogger(__name__)

STATIC_FLAG = f"{DOMAIN}_static_ready"
JS_FLAG = f"{DOMAIN}_js_ready"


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
    """把托管在本集成里的四张卡片注册成前端资源。

    卡片 JS 随集成一起发布，路径由集成自己提供：用户不需要再手动把 js 拷进
    config/www、也不需要去「资源」里加一条，升级集成时卡片跟着一起升级，
    不会出现「组件更新了、www 里还是旧卡片」的错位。
    标志位保证多个条目、条目反复重载都只注册一次。
    """
    try:
        from homeassistant.components import frontend
        from homeassistant.components.http import StaticPathConfig
    except ImportError:  # pragma: no cover - 极端裁剪环境
        _LOGGER.warning("前端组件不可用，跳过卡片注册")
        return

    frontend_dir = Path(__file__).parent / "frontend"
    configs: list = []
    urls: list[str] = []
    for filename in CARD_FILES:
        path = frontend_dir / filename
        if not path.is_file():
            _LOGGER.error("卡片资源缺失：%s", path)
            continue
        url = CARD_URL.format(filename=filename)
        configs.append(StaticPathConfig(url, str(path), False))
        urls.append(url)

    if not urls:
        return

    if not hass.data.get(STATIC_FLAG):
        await hass.http.async_register_static_paths(configs)
        hass.data[STATIC_FLAG] = True

    if not hass.data.get(JS_FLAG):
        for url in urls:
            frontend.add_extra_js_url(hass, url)
        hass.data[JS_FLAG] = True

    _LOGGER.debug("已托管卡片资源：%s", ", ".join(urls))