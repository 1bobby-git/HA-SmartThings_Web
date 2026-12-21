"""Door locks: the SmartThings ``lock`` capability and a connected vehicle's doors."""

from __future__ import annotations

from homeassistant.components.lock import LockEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartThingsWebConfigEntry
from .bridge_client import BridgeClientError, bridge_error_message
from .entity import SmartThingsWebEntity
from .models import (
    BridgeCommandDescriptor,
    BridgeDevice,
    BridgeState,
    SmartThingsWebRuntime,
    air_conditioner_sibling,
    door_lock_command,
    token_values,
)
from .vehicle import (
    DOOR_LOCK_ROLE,
    VEHICLE_COMMAND_TIMEOUT,
    vehicle_command,
    vehicle_door_is_locked,
    vehicle_door_lock_for_state,
)

# "not fully locked" means the bolt did not reach its position, so never report
# such a door as locked; the raw value stays visible as an attribute.
_LOCK_VALUES = {
    "locked": True,
    "unlocked": False,
    "unlocked with timeout": False,
    "not fully locked": False,
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Create a lock only where the Bridge publishes that door's own commands."""
    runtime = entry.runtime_data
    known: set[str] = set()

    def discover() -> None:
        entities = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id:
                continue
            for state in device.states.values():
                unique_id = "_".join((device.device_id, *state.key))
                if unique_id in known:
                    continue
                if vehicle_door_lock_for_state(device, state):
                    entity_type = SmartThingsWebVehicleLock
                elif _has_door_lock_command(device, state):
                    entity_type = SmartThingsWebDoorLock
                else:
                    continue
                known.add(unique_id)
                entities.append(entity_type(runtime, device, state))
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


class SmartThingsWebDoorLock(SmartThingsWebEntity, LockEntity):
    """A SmartThings door lock; shows only the lock state that the device reports."""

    _attr_translation_key = "door_lock"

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
            and _has_door_lock_command(device, state)
        )

    @property
    def is_locked(self) -> bool | None:
        """Accepted is not done: only the reported lock value changes the state."""
        state = self.bridge_state
        value = state.value if state is not None else None
        return _LOCK_VALUES.get(value.strip().lower()) if isinstance(value, str) else None

    @property
    def extra_state_attributes(self) -> dict[str, object]:
        state = self.bridge_state
        return {"smartthings_raw_value": state.value} if state is not None else {}

    async def async_lock(self, **kwargs: object) -> None:
        await self._async_command("lock")

    async def async_unlock(self, **kwargs: object) -> None:
        await self._async_command("unlock")

    async def _async_command(self, command: str) -> None:
        state = self.bridge_state
        descriptor = (
            _supported_door_lock_command(self.bridge_device, state, command)
            if state is not None
            else None
        )
        if descriptor is None:
            raise HomeAssistantError(f"SmartThings Web door lock does not support {command}")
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
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("door lock command", err)) from err


def _has_door_lock_command(device: BridgeDevice, state: BridgeState) -> bool:
    """Some locks accept only one direction, so one usable command is enough."""
    return any(
        _supported_door_lock_command(device, state, command) is not None
        for command in ("lock", "unlock")
    )


def _supported_door_lock_command(
    device: BridgeDevice | None, state: BridgeState, command: str
) -> BridgeCommandDescriptor | None:
    """Return the published command unless the lock itself says it lacks it."""
    descriptor = door_lock_command(device, state, command)
    if descriptor is None:
        return None
    supported_state = air_conditioner_sibling(device, state, "supportedLockCommands")
    supported = token_values(supported_state.value) if supported_state is not None else []
    return descriptor if not supported or command in supported else None
