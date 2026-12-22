"""Location mode and automation rule logic for SmartThings Web.

The Home Assistant entity classes live in select.py, switch.py and button.py;
this module holds only their platform-free behavior.
"""

from __future__ import annotations

import asyncio
from typing import Any

from homeassistant.exceptions import HomeAssistantError

from .bridge_client import BridgeClientError, bridge_error_message
from .const import DOMAIN
from .models import (
    BridgeLocationMode,
    BridgeRule,
    SmartThingsWebRuntime,
    location_automation,
    location_name,
    location_unique_id,
)


def mode_options(modes: tuple[BridgeLocationMode, ...]) -> dict[str, str]:
    """Map a shown option to its mode id; a repeated label gets its mode name."""
    labels = [mode.label for mode in modes]
    options: dict[str, str] = {}
    for mode in modes:
        option = mode.label if labels.count(mode.label) == 1 else f"{mode.label} ({mode.name})"
        while option in options:
            option = f"{option} *"
        options[option] = mode.mode_id
    return options


def location_rules(runtime: SmartThingsWebRuntime) -> tuple[BridgeRule, ...]:
    """Visible rules of the configured location, once the Bridge has read them."""
    automation = location_automation(runtime.inventory, runtime.location_id)
    return automation.rules if automation is not None and automation.rules else ()


def has_location_modes(runtime: SmartThingsWebRuntime) -> bool:
    """Whether the configured location's modes were read and can be set."""
    automation = location_automation(runtime.inventory, runtime.location_id)
    return bool(automation and automation.modes and automation.can_set_mode)


async def _async_execute(
    runtime: SmartThingsWebRuntime,
    action: str,
    *,
    target_type: str,
    target_id: str,
    command: str,
    arguments: list[Any] | None = None,
) -> None:
    try:
        result = await runtime.client.async_execute_command(
            target_type=target_type,
            target_id=target_id,
            command=command,
            arguments=arguments or [],
        )
    except BridgeClientError as err:
        raise HomeAssistantError(bridge_error_message(action, err)) from err
    if getattr(result, "status", None) not in {"confirmed", "already_confirmed"}:
        return
    try:
        # One read closes the push delivery race; never set the requested value locally.
        async with asyncio.timeout(3):
            latest = await runtime.client.async_get_inventory()
        runtime.apply_inventory(latest)
    except (BridgeClientError, TimeoutError):
        pass


def _location_device_info(runtime: SmartThingsWebRuntime) -> dict[str, Any]:
    return {
        "identifiers": {(DOMAIN, runtime.location_id)},
        "name": location_name(runtime.inventory, runtime.location_id),
        "manufacturer": "SmartThings",
    }


def _rules_device_info(runtime: SmartThingsWebRuntime) -> dict[str, Any]:
    return {
        "identifiers": {(DOMAIN, f"{runtime.location_id}_rules")},
        "name": f"{location_name(runtime.inventory, runtime.location_id)} Automations",
        "manufacturer": "SmartThings",
    }


class _LocationAutomationEntity:
    _attr_should_poll = False
    _attr_has_entity_name = True
    runtime: SmartThingsWebRuntime

    async def async_added_to_hass(self) -> None:
        """Follow mode and rule changes, plus what decides availability and names."""
        write = self.async_write_ha_state  # type: ignore[attr-defined]
        self.async_on_remove(self.runtime.subscribe(write))  # type: ignore[attr-defined]
        self.async_on_remove(  # type: ignore[attr-defined]
            self.runtime.subscribe_location_automation(write)
        )


class LocationModeSelectLogic(_LocationAutomationEntity):
    """SmartThings location mode (Home, Away, Night...)."""

    _attr_translation_key = "location_mode"

    def __init__(self, runtime: SmartThingsWebRuntime) -> None:
        self.runtime = runtime
        self._attr_unique_id = location_unique_id(runtime.location_id, "location_mode")
        self._attr_device_info = _location_device_info(runtime)

    def _options(self) -> dict[str, str]:
        automation = location_automation(self.runtime.inventory, self.runtime.location_id)
        return mode_options(automation.modes) if automation and automation.modes else {}

    @property
    def available(self) -> bool:
        return has_location_modes(self.runtime)

    @property
    def options(self) -> list[str]:
        return list(self._options())

    @property
    def current_option(self) -> str | None:
        automation = location_automation(self.runtime.inventory, self.runtime.location_id)
        if automation is None or automation.current_mode_id is None:
            return None
        for option, mode_id in self._options().items():
            if mode_id == automation.current_mode_id:
                return option
        return None

    async def async_select_option(self, option: str) -> None:
        mode_id = self._options().get(option)
        if mode_id is None:
            raise HomeAssistantError(f"Unknown SmartThings mode: {option}")
        await _async_execute(
            self.runtime, "Location mode change",
            target_type="location", target_id=self.runtime.location_id,
            command="setMode", arguments=[mode_id],
        )


class RuleSwitchLogic(_LocationAutomationEntity):
    """Turns one SmartThings automation rule on or off."""

    _attr_entity_registry_enabled_default = False

    def __init__(self, runtime: SmartThingsWebRuntime, rule: BridgeRule) -> None:
        self.runtime = runtime
        self.rule_id = rule.rule_id
        self._attr_name = rule.name
        self._attr_unique_id = location_unique_id(runtime.location_id, f"rule_{rule.rule_id}")
        self._attr_device_info = _rules_device_info(runtime)

    def _rule(self) -> BridgeRule | None:
        return next((rule for rule in location_rules(self.runtime) if rule.rule_id == self.rule_id), None)

    @property
    def available(self) -> bool:
        return self._rule() is not None

    @property
    def is_on(self) -> bool | None:
        rule = self._rule()
        return rule.enabled if rule is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        rule = self._rule()
        if rule is None:
            return {}
        return {
            "execution_location": rule.execution_location,
            "last_executed": rule.executed_at,
            "last_updated": rule.updated_at,
        }

    async def async_turn_on(self, **kwargs: Any) -> None:
        await self._async_set(True)

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self._async_set(False)

    async def _async_set(self, enabled: bool) -> None:
        await _async_execute(
            self.runtime, "Automation rule change",
            target_type="rule", target_id=self.rule_id,
            command="enable" if enabled else "disable",
        )


class RuleButtonLogic(_LocationAutomationEntity):
    """Runs one SmartThings automation rule's actions now."""

    _attr_translation_key = "rule_run"
    _attr_entity_registry_enabled_default = False

    def __init__(self, runtime: SmartThingsWebRuntime, rule: BridgeRule) -> None:
        self.runtime = runtime
        self.rule_id = rule.rule_id
        self._attr_translation_placeholders = {"rule": rule.name}
        self._attr_unique_id = location_unique_id(runtime.location_id, f"rule_{rule.rule_id}_run")
        self._attr_device_info = _rules_device_info(runtime)

    @property
    def available(self) -> bool:
        return any(rule.rule_id == self.rule_id for rule in location_rules(self.runtime))

    async def async_press(self) -> None:
        # A run is never retried: the Bridge accepts it once and cannot read its effect.
        await _async_execute(
            self.runtime, "Automation rule run",
            target_type="rule", target_id=self.rule_id, command="execute",
        )
