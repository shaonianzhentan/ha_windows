"""配置流程：选设备 → 自动配对通知实体。

桌面端已经是一个标准 mobile_app 设备，所以这里不需要填 host/token/设备名，
只需要指定「哪台机器」，以及它的 notify 实体（用于下发命令）。
"""

from __future__ import annotations

import logging

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, OptionsFlow
from homeassistant.core import callback
from homeassistant.data_entry_flow import FlowResult
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import selector

from .const import CONF_DEVICE_ID, CONF_NOTIFY_ENTITY, DOMAIN

_LOGGER = logging.getLogger(__name__)

# 桌面端专属传感器名片段，用来判断这台设备是不是 Windows 桌面端（仅作日志提示）
DESKTOP_HINTS = ("系统资源", "会话状态", "系统音量", "活动窗口", "显示器")

DATA_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_DEVICE_ID): selector.DeviceSelector(
            selector.DeviceSelectorConfig(integration="mobile_app")
        ),
        vol.Optional(CONF_NOTIFY_ENTITY): selector.EntitySelector(
            selector.EntitySelectorConfig(domain="notify")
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

    VERSION = 1

    async def async_step_user(self, user_input: dict | None = None) -> FlowResult:
        errors: dict[str, str] = {}

        if user_input is not None:
            device_id: str = user_input[CONF_DEVICE_ID]
            device = dr.async_get(self.hass).async_get(device_id)
            if device is None:
                errors["base"] = "device_not_found"
            else:
                candidates = _notify_entities(self.hass, device_id)
                notify_entity = user_input.get(CONF_NOTIFY_ENTITY)

                if notify_entity and notify_entity not in candidates:
                    errors["base"] = "notify_not_match"
                elif not candidates:
                    errors["base"] = "no_notify_entity"
                elif not notify_entity and len(candidates) == 1:
                    notify_entity = candidates[0]
                elif not notify_entity:
                    # 一台设备有多个通知实体时不能替用户猜
                    errors["base"] = "notify_required"

                if not errors:
                    if not _looks_like_desktop(self.hass, device_id):
                        _LOGGER.warning(
                            "%s 上没有找到桌面端特征传感器，仍按用户选择添加",
                            device.name,
                        )
                    await self.async_set_unique_id(device_id)
                    self._abort_if_unique_id_configured()
                    return self.async_create_entry(
                        title=device.name_by_user or device.name or device_id,
                        data={
                            CONF_DEVICE_ID: device_id,
                            CONF_NOTIFY_ENTITY: notify_entity,
                        },
                    )

        schema = self.add_suggested_values_to_schema(
            DATA_SCHEMA, user_input
        ) if user_input else DATA_SCHEMA
        return self.async_show_form(
            step_id="user",
            data_schema=schema,
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return HaWindowsOptionsFlow()


class HaWindowsOptionsFlow(OptionsFlow):
    """只允许改通知实体（换了设备名/重新注册后 slug 会变）。"""

    async def async_step_init(self, user_input: dict | None = None) -> FlowResult:
        errors: dict[str, str] = {}
        device_id = self.config_entry.data[CONF_DEVICE_ID]

        if user_input is not None:
            notify_entity = user_input.get(CONF_NOTIFY_ENTITY)
            candidates = _notify_entities(self.hass, device_id)
            if notify_entity and notify_entity not in candidates:
                errors["base"] = "notify_not_match"
            else:
                data = {**self.config_entry.data, CONF_NOTIFY_ENTITY: notify_entity}
                self.hass.config_entries.async_update_entry(
                    self.config_entry, data=data
                )
                return self.async_create_entry(title="", data={})

        schema = vol.Schema(
            {
                vol.Required(
                    CONF_NOTIFY_ENTITY,
                    default=self.config_entry.data.get(CONF_NOTIFY_ENTITY),
                ): selector.EntitySelector(
                    selector.EntitySelectorConfig(domain="notify")
                ),
            }
        )
        if user_input:
            schema = self.add_suggested_values_to_schema(schema, user_input)
        return self.async_show_form(
            step_id="init",
            data_schema=schema,
            errors=errors,
        )