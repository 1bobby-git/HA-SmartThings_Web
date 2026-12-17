"""Door lock of a connected vehicle (vehicleDoorState lock/unlock)."""

from __future__ import annotations

from homeassistant.components.lock import LockEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartThingsWebConfigEntry
from .bridge_client import BridgeClientError, bridge_error_message
from .entity import SmartThingsWebEntity
from .models import BridgeDevice, BridgeState, SmartThingsWebRuntime
from .vehicle import (
    DOOR_LOCK_ROLE,
    VEHICLE_COMMAND_TIMEOUT,
    vehicle_command,
    vehicle_door_is_locked,
    vehicle_door_lock_for_state,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Create a lock only for a vehicle that publishes both door commands."""
    runtime = entry.runtime_data
    known: set[str] = set()

    def discover() -> None:
        entities = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id:
                continue
            for state in device.states.values():
                unique_id = "_".join((device.device_id, *state.key))
                if unique_id in known or not vehicle_door_lock_for_state(device, state):
                    continue
                known.add(unique_id)
                entities.append(SmartThingsWebVehicleLock(runtime, device, state))
        if entities:
            async_add_entities(entities)

    discover()
    entry.async_on_unload(runtime.subscribe(discover))


class SmartThingsWebVehicleLock(SmartThingsWebEntity, LockEntity):
    """A car's door lock; shows only the lock state that the car reports."""

    _attr_translation_key = "vehicle_door_lock"

    def __init__(self, runtime: SmartThingsWebRuntime, device: BridgeDevice, state: BridgeState) -> None:
        super().__init__(runtime, device, state, None)

    @property
    def available(self) -> bool:
        device = self.bridge_device
        state = device.states.get(self.state_key) if device is not None else None
        return (
            super().available
            and device is not None
            and state is not None
            and vehicle_door_lock_for_state(device, state)
        )

    @property
    def is_locked(self) -> bool | None:
        """A car command is acknowledged, not confirmed: never assume the new state."""
        state = self.bridge_state
        return vehicle_door_is_locked(state.value) if state is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, object]:
        state = self.bridge_state
        return {"smartthings_raw_value": state.value} if state is not None else {}

    async def async_lock(self, **kwargs: object) -> None:
        await self._async_command("lock")

    async def async_unlock(self, **kwargs: object) -> None:
        await self._async_command("unlock")

    async def _async_command(self, command: str) -> None:
        device = self.bridge_device
        descriptor = (
            vehicle_command(device, DOOR_LOCK_ROLE, command, self.state_key[0], self.state_key[1])
            if device is not None
            else None
        )
        if descriptor is None or descriptor.arguments:
            raise HomeAssistantError("SmartThings Web vehicle door command is unavailable")
        try:
            await self.runtime.client.async_execute_command(
                target_type="device",
                target_id=self.device_id,
                component=descriptor.component,
                capability=descriptor.capability,
                command=descriptor.command,
                arguments=[],
                require_advanced=True,
                confirm=False,
                timeout=VEHICLE_COMMAND_TIMEOUT,
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("vehicle door command", err)) from err
