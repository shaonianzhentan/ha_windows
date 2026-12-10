"""ha_windows：把 HomeAssistant 桌面端（Windows）的操作能力暴露成 HA 原生实体。

本集成不做设备接入——桌面端自己就是一个标准 mobile_app 设备（传感器、notify 实体、
事件上行都由它负责）。这里只补三件事：

1. 控制实体：只挂一个媒体播放器，音量 / 媒体键 / 屏幕锁全在它身上，命令走桌面端自己的 notify 实体；
2. 在线判定：notify 对离线设备照样返回成功，所以发命令前必须由这里拦住；
3. 卡片托管：五张遥控卡片随集成发布并自动注册资源。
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
    CONFIG_ENTRY_VERSION,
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


async def async_migrate_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """1.x 条目把 notify 实体写死在 data 里，升级时丢掉它。"""
    if entry.version >= CONFIG_ENTRY_VERSION:
        return True

    if entry.version == 1:
        data = {
            key: value
            for key, value in entry.data.items()
            if key != CONF_NOTIFY_ENTITY
        }
        hass.config_entries.async_update_entry(
            entry, data=data, version=CONFIG_ENTRY_VERSION
        )
        _LOGGER.info("%s 的条目已迁移到 v%d：改为运行时解析 notify 实体",
                     entry.title, CONFIG_ENTRY_VERSION)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    await _async_setup_once(hass)
    # 卡片资源可能在集成重载后需要补注册（内部有标志位，不会重复注入 JS）
    await _async_register_frontend(hass)
    registry: DeviceRegistry = hass.data[DOMAIN]

    device = WindowsDevice(hass, entry.entry_id, entry.data[CONF_DEVICE_ID])
    registry.async_add(device)
    await registry.async_start()

    if device.notify_entity is None:
        _LOGGER.info(
            "%s 下还没有 notify 实体，命令暂时发不出去；桌面端注册后会自动接上",
            device.name,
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