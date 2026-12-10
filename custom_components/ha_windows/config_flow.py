"""配置流程：只选设备，一切都靠设备反查。

桌面端已经是一个标准 mobile_app 设备，所以这里不需要填 host/token/设备名，
也不需要选 notify 实体——命令入口在运行时按 device_id 从实体注册表现查，
设备改名、实体 ID 重新 slug 化都不会让条目失效。
"""

from __future__ import annotations

import logging

import voluptuous as vol

from homeassistant.config_entries import ConfigFlow
from homeassistant.data_entry_flow import FlowResult
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import selector

from .const import CONF_DEVICE_ID, CONFIG_ENTRY_VERSION, DOMAIN

_LOGGER = logging.getLogger(__name__)

# 桌面端专属传感器名片段，用来判断这台设备是不是 Windows 桌面端（仅作日志提示）
DESKTOP_HINTS = ("系统资源", "会话状态", "系统音量", "活动窗口", "显示器")

DATA_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_DEVICE_ID): selector.DeviceSelector(
            selector.DeviceSelectorConfig(integration="mobile_app")
        ),
    }
)


def _notify_entities(hass, device_id: str) -> list[str]:
    registry = er.async_get(hass)
    return [
        entry.entity_id
        for entry in er.async_entries_for_device(
            registry, device_id, include_disabled_entities=False
        )
        if entry.domain == "notify"
    ]


def _looks_like_desktop(hass, device_id: str) -> bool:
    registry = er.async_get(hass)
    for entry in er.async_entries_for_device(
        registry, device_id, include_disabled_entities=False
    ):
        name = entry.original_name or entry.entity_id
        if any(hint in name for hint in DESKTOP_HINTS):
            return True
    return False


class HaWindowsConfigFlow(ConfigFlow, domain=DOMAIN):
    """添加一台 Windows 桌面端。"""

    VERSION = CONFIG_ENTRY_VERSION

    async def async_step_user(self, user_input: dict | None = None) -> FlowResult:
        errors: dict[str, str] = {}

        if user_input is not None:
            device_id: str = user_input[CONF_DEVICE_ID]
            device = dr.async_get(self.hass).async_get(device_id)
            if device is None:
                errors["base"] = "device_not_found"
            else:
                # 不阻断：桌面端可能还没连上来，notify 实体晚一点才出现
                if not _notify_entities(self.hass, device_id):
                    _LOGGER.info(
                        "%s 下暂时没有 notify 实体，等桌面端完成注册后会自动接上",
                        device.name,
                    )
                elif not _looks_like_desktop(self.hass, device_id):
                    _LOGGER.warning(
                        "%s 上没有找到桌面端特征传感器，仍按用户选择添加",
                        device.name,
                    )

                await self.async_set_unique_id(device_id)
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title=device.name_by_user or device.name or device_id,
                    data={CONF_DEVICE_ID: device_id},
                )

        schema = DATA_SCHEMA
        if user_input:
            schema = self.add_suggested_values_to_schema(DATA_SCHEMA, user_input)
        return self.async_show_form(
            step_id="user",
            data_schema=schema,
            errors=errors,
        )