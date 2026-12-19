"""Device action buttons for SmartThings Web."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .hub import async_hub_action, hub_info
from .location_automation import RuleButtonLogic, location_rules
from . import SmartThingsWebConfigEntry
from .command_controls import CatalogCommandEntityMixin, catalog_commands, command_suffix
from .bridge_client import BridgeClientError, bridge_error_message
from .entity import SmartThingsWebDeviceEntity, suggested_entity_object_id
from .models import (
    BridgeControl,
    BridgeDevice,
    SmartThingsWebRuntime,
    button_controls,
    control_label,
    refresh_controls,
    safe_observed_control,
)
from .vehicle import (
    HVAC_ROLE,
    VEHICLE_COMMAND_TIMEOUT,
    build_hvac_remote_argument,
    vehicle_hvac_commands,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Create only buttons observed in SmartThings Web device details."""
    runtime = entry.runtime_data
    known: set[str] = set()

    def discover() -> None:
        entities = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id:
                continue
            controls = button_controls(device)
            if controls:
                actual_refresh_ids = {
                    control.control_id for control in refresh_controls(device)
                }
                for control in controls:
                    if _mentions_refresh(control) and control.control_id not in actual_refresh_ids:
                        continue
                    unique_id = f"{device.device_id}_button_{control.control_id}"
                    if unique_id in known:
                        continue
                    known.add(unique_id)
                    entities.append(SmartThingsWebButton(runtime, device, control))
            for kind in vehicle_hvac_commands(device):
                unique_id = f"{device.device_id}_{vehicle_hvac_button_suffix(kind)}"
                if unique_id not in known:
                    known.add(unique_id)
                    entities.append(SmartThingsWebVehicleHvacButton(runtime, device, kind))
            for command in catalog_commands(device, "button"):
                unique_id = f"{device.device_id}_{command_suffix('button', command)}"
                if unique_id not in known:
                    known.add(unique_id)
                    entities.append(SmartThingsWebCommandButton(runtime, device, command))
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id or hub_info(device) is None:
                continue
            actions = ["ping", "reboot"]
            if hub_info(device).zwave_radio == "ok":
                actions.append("zwaveRepair")
            for action in actions:
                hub_key = f"{device.device_id}_hub_{action}"
                if hub_key not in known:
                    known.add(hub_key)
                    entities.append(SmartThingsWebHubButton(runtime, device, action))
        for rule in location_rules(runtime):
            rule_key = f"rule_{rule.rule_id}_run"
            if rule_key not in known:
                known.add(rule_key)
                entities.append(SmartThingsWebRuleButton(runtime, rule))
        if entities:
            async_add_entities(entities)

    discover()
    entry.async_on_unload(runtime.subscribe(discover))


def _mentions_refresh(control: BridgeControl) -> bool:
    """Return whether a button control text indicates a refresh action."""
    haystack = " ".join(
        item
        for item in (
            control.control_id,
            control.label,
            control.attribute or "",
            *control.commands,
        )
        if item
    ).lower()
    return "refresh" in haystack


class SmartThingsWebButton(SmartThingsWebDeviceEntity, ButtonEntity):
    """Run one observed device action through SmartThings Web."""

    def __init__(
        self,
        runtime: SmartThingsWebRuntime,
        device: BridgeDevice,
        control: BridgeControl,
    ) -> None:
        self.control = control
        suffix = f"button_{control.control_id}"
        refresh = any(
            candidate.control_id == control.control_id
            for candidate in refresh_controls(device)
        )
        super().__init__(
            runtime,
            device,
            suffix,
            None if refresh else control_label(control, "Button"),
        )
        if refresh:
            self._attr_translation_key = "refresh"
            self._attr_entity_picture = None
            self._attr_icon = "mdi:refresh"
            self._attr_entity_category = EntityCategory.CONFIG
            self._attr_suggested_object_id = suggested_entity_object_id(
                runtime, device, "refresh"
            )
            if self._attr_suggested_object_id is not None:
                self.entity_id = f"button.{self._attr_suggested_object_id}"

    @property
    def available(self) -> bool:
        """Stay available only while the exact observed button still exists."""
        device = self.bridge_device
        control = (
            device.controls.get(self.control.control_id) if device is not None else None
        )
        return (
            super().available
            and control is not None
            and control.kind == "button"
            and safe_observed_control(control)
        )

    async def async_press(self) -> None:
        """Request a device action without optimistic state mutation."""
        device = self.bridge_device
        control = (
            device.controls.get(self.control.control_id) if device is not None else None
        )
        if (
            control is None
            or control.kind != "button"
            or not safe_observed_control(control)
        ):
            raise HomeAssistantError("SmartThings Web button control is unavailable")
        try:
            command = (
                "refresh"
                if any(
                    candidate.control_id == control.control_id
                    for candidate in refresh_controls(device)
                )
                else "press"
            )
            await self.runtime.client.async_execute_command(
                target_type="device",
                target_id=self.device_id,
                control_id=control.control_id,
                control_label=control.label,
                component=control.component,
                capability=control.capability,
                attribute=control.attribute,
                command=command,
                arguments=[],
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("button command", err)) from err


class SmartThingsWebCommandButton(CatalogCommandEntityMixin, SmartThingsWebDeviceEntity, ButtonEntity):
    """One stateless catalog action, acknowledged but not state-confirmed."""

    _command_kind = "button"

    async def async_press(self) -> None:
        await self._async_send([])


def vehicle_hvac_button_suffix(kind: str) -> str:
    """Stable unique-id suffix of the remote HVAC buttons."""
    return f"vehicle_hvac_remote_{kind}"


class SmartThingsWebVehicleHvacButton(SmartThingsWebDeviceEntity, ButtonEntity):
    """Remote climate start (with safe defaults) or stop of a connected vehicle."""

    def __init__(self, runtime: SmartThingsWebRuntime, device: BridgeDevice, kind: str) -> None:
        self.kind = kind
        super().__init__(runtime, device, vehicle_hvac_button_suffix(kind), None)
        self._attr_translation_key = f"vehicle_hvac_remote_{kind}"

    @property
    def available(self) -> bool:
        device = self.bridge_device
        return super().available and device is not None and self.kind in vehicle_hvac_commands(device)

    async def async_press(self) -> None:
        device = self.bridge_device
        descriptor = vehicle_hvac_commands(device).get(self.kind) if device is not None else None
        if descriptor is None or descriptor.capability_role != HVAC_ROLE:
            raise HomeAssistantError("SmartThings Web vehicle climate command is unavailable")
        arguments: list[object] = []
        if self.kind == "on":
            argument = build_hvac_remote_argument(descriptor.arguments[0].schema, defaults=True)
            if argument is None:
                raise HomeAssistantError("SmartThings Web vehicle climate settings are not supported")
            arguments = [argument]
        try:
            await self.runtime.client.async_execute_command(
                target_type="device",
                target_id=self.device_id,
                component=descriptor.component,
                capability=descriptor.capability,
                command=descriptor.command,
                arguments=arguments,
                require_advanced=True,
                confirm=False,
                timeout=VEHICLE_COMMAND_TIMEOUT,
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("vehicle climate command", err)) from err


class SmartThingsWebRuleButton(RuleButtonLogic, ButtonEntity):
    """Runs one SmartThings automation rule's actions now."""


class SmartThingsWebHubButton(SmartThingsWebDeviceEntity, ButtonEntity):
    """Ping or reboot a SmartThings hub, as the Advanced web's hub page does."""

    _attr_entity_category = EntityCategory.CONFIG

    def __init__(self, runtime: SmartThingsWebRuntime, device: BridgeDevice, action: str) -> None:
        self.action = action
        key = {"ping": "ping", "reboot": "reboot", "zwaveRepair": "zwave_repair"}[action]
        super().__init__(runtime, device, f"hub_{key}", None)
        self._attr_translation_key = f"hub_{key}"
        self._attr_icon = {"ping": "mdi:lan-check", "reboot": "mdi:restart", "zwave_repair": "mdi:wrench"}[key]
        # A reboot or a network repair disturbs every hub-connected device for a while.
        self._attr_entity_registry_enabled_default = action == "ping"

    @property
    def available(self) -> bool:
        # Ping is how a user checks an unreachable hub, so it never waits for "online".
        return hub_info(self.runtime.inventory.devices.get(self.device_id)) is not None

    async def async_press(self) -> None:
        await async_hub_action(self.runtime, self.device_id, self.action)
