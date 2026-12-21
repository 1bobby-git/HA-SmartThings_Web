"""Base entities for SmartThings Web."""

from __future__ import annotations

from typing import Any

from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity

from .const import DOMAIN
from .models import (
    BridgeDevice,
    BridgeState,
    SmartThingsWebRuntime,
    _safe_device_asset_url,
    device_hardware_version,
    device_manufacturer,
    device_model,
    device_software_version,
    entity_unique_id,
    is_people_counter,
    room_free_display_name,
)
from .naming import (
    canonical_entity_object_id,
    canonical_primary_control_object_id,
    state_object_id_name,
)


_LAUNDRY_APPLIANCE_TYPES = {"dryer", "washer"}

_DEVICE_TYPE_ICONS = {
    "air_conditioner": "mdi:air-conditioner",
    "air_purifier": "mdi:air-purifier",
    "camera": "mdi:cctv",
    "camera_security": "mdi:cctv",
    "car": "mdi:car",
    "contact_sensor": "mdi:door",
    "dishwasher": "mdi:dishwasher",
    "dryer": "mdi:tumble-dryer",
    "fan": "mdi:fan",
    "hub": "mdi:hub",
    "light": "mdi:lightbulb",
    "motion_sensor": "mdi:motion-sensor",
    "refrigerator": "mdi:fridge",
    "speaker": "mdi:speaker",
    "switch": "mdi:toggle-switch",
    "temp_humidity_sensor": "mdi:thermometer-water",
    "washer": "mdi:washing-machine",
}


def device_registry_fields(
    device: BridgeDevice,
    *,
    display_name: str | None = None,
) -> dict[str, Any]:
    """Return official-style registry metadata available from the web snapshot.

    Home Assistant 2026.11 turned ``DeviceInfo`` from a dict into a dataclass and
    reports dict-style use, so code that needs the single values reads them here.
    """
    return {
        "identifiers": {(DOMAIN, device.device_id)},
        "name": display_name if display_name is not None else device.name,
        "manufacturer": device_manufacturer(device),
        "model": device_model(device),
        "hw_version": device_hardware_version(device),
        "sw_version": device_software_version(device),
        "configuration_url": "https://account.smartthings.com",
    }


def device_info_for(
    device: BridgeDevice,
    *,
    display_name: str | None = None,
) -> DeviceInfo:
    """Return the same metadata in the shape entities hand to Home Assistant."""
    return DeviceInfo(**device_registry_fields(device, display_name=display_name))


def _entity_picture_for(device: BridgeDevice) -> str | None:
    """Return an allowlisted SmartThings entity-picture URL for this device."""
    if device.presentation is None:
        return None
    preferred = device.presentation.icon_url if device.online else None
    fallback = (
        device.presentation.inactive_icon_url
        if device.presentation.inactive_icon_url is not None
        else device.presentation.icon_url
    )
    if device.online:
        return (
            _safe_device_asset_url(preferred, animation=False)
            or _safe_device_asset_url(fallback, animation=False)
        )
    return _safe_device_asset_url(fallback, animation=False)


def device_icon_for(device: BridgeDevice) -> str | None:
    """Return a safe fallback icon when SmartThings has no static picture."""
    if is_people_counter(device):
        return "mdi:counter"
    candidates = []
    if device.presentation is not None:
        candidates.append(device.presentation.asset_type)
    candidates.append(device.device_type)
    for candidate in candidates:
        normalized = _normalized_device_type(candidate)
        icon = _DEVICE_TYPE_ICONS.get(normalized)
        if icon is not None:
            return icon
    return None


def _normalized_device_type(value: str | None) -> str:
    return (value or "").strip().lower().replace("-", "_")


_PRIMARY_DEVICE_ENTITY_SUFFIXES = {
    "climate", "cover", "fan", "geolocation", "image", "media_player",
}
_PRIMARY_CONTROL_DEVICE_ENTITY_SUFFIXES = {"fan"}

_ENTITY_PLATFORM_DOMAINS = {
    "binary_sensor",
    "button",
    "climate",
    "cover",
    "device_tracker",
    "event",
    "fan",
    "image",
    "light",
    "lock",
    "media_player",
    "number",
    "select",
    "sensor",
    "switch",
    "update",
}


def suggested_entity_object_id(
    runtime: SmartThingsWebRuntime,
    device: BridgeDevice,
    entity_name: str | None = None,
) -> str | None:
    """Return the full canonical object ID used for creation and restore.

    Current Home Assistant entity-ID generation can prefix both the assigned
    area and the device name when only an entity-local base is supplied.  A
    SmartThings device whose real name already begins with its room would then
    restore as ``room_room_device_entity``.  Supplying the complete canonical
    object ID bypasses that template and keeps the SmartThings name exactly
    once.
    """
    return canonical_entity_object_id(runtime.inventory, device, entity_name)


def suggested_primary_control_object_id(
    runtime: SmartThingsWebRuntime,
    device: BridgeDevice,
) -> str | None:
    """Return the domain-independent object ID for the device's main control."""
    return canonical_primary_control_object_id(runtime.inventory, device)


def set_initial_entity_id(
    entity: Entity,
    object_id: str | None,
    runtime: SmartThingsWebRuntime,
    device: BridgeDevice,
) -> None:
    """Use HA's supported integration suggestion path for a canonical ID.

    The suggestion is remembered, so the registry migration can tell an ID that
    this integration generated from one that the user chose.
    """
    if object_id is None:
        return
    domain = type(entity).__module__.rsplit(".", 1)[-1]
    if domain in _ENTITY_PLATFORM_DOMAINS:
        entity.entity_id = f"{domain}.{object_id}"
        remember = getattr(runtime, "remember_suggested_object_id", None)
        if remember is not None:
            remember(domain, entity._attr_unique_id, object_id, device)


def migrate_entity_original_name(
    hass: object,
    domain: str,
    unique_id: str,
    original_name: str | None,
) -> None:
    """Refine an existing generated name while preserving user overrides."""
    if original_name is None:
        return
    registry = er.async_get(hass)
    entity_id = registry.async_get_entity_id(domain, DOMAIN, unique_id)
    if entity_id is None:
        return
    entry = registry.async_get(entity_id)
    if entry is None or entry.original_name == original_name:
        return
    registry.async_update_entity(entity_id, original_name=original_name)


class SmartThingsWebEntity(Entity):
    """Base SmartThings Web push entity."""

    _attr_should_poll = False
    _attr_has_entity_name = True

    def __init__(
        self,
        runtime: SmartThingsWebRuntime,
        device: BridgeDevice,
        state: BridgeState,
        name: str | None,
        *,
        primary_control: bool = False,
        object_id_name: str | None = None,
    ) -> None:
        self.runtime = runtime
        self.device_id = device.device_id
        self.state_key = state.key
        if name is not None:
            self._attr_name = name
        self._attr_unique_id = entity_unique_id(device.device_id, state)
        self._attr_suggested_object_id = (
            suggested_primary_control_object_id(runtime, device)
            if primary_control
            else suggested_entity_object_id(
                runtime, device, object_id_name or (
                    name or state.attribute if state.attribute == "switch"
                    else state_object_id_name(runtime.inventory, device, state)
                )
            )
        )
        set_initial_entity_id(self, self._attr_suggested_object_id, runtime, device)
        self._attr_device_info = device_info_for(
            device,
            display_name=room_free_display_name(runtime, device),
        )
        if primary_control:
            _attach_visuals(self, device)

    @property
    def available(self) -> bool:
        """Return device availability."""
        device = self.runtime.inventory.devices.get(self.device_id)
        if device is None:
            return False
        if device.online:
            return True
        return (
            device.states.get(self.state_key) is not None
            and _offline_laundry_state_is_readable(device)
        )

    @property
    def bridge_state(self) -> BridgeState | None:
        """Return the current state."""
        device = self.bridge_device
        return device.states.get(self.state_key) if device else None

    @property
    def bridge_device(self) -> BridgeDevice | None:
        """Return the latest immutable device snapshot backing this state entity."""
        return self.runtime.inventory.devices.get(self.device_id)

    async def async_added_to_hass(self) -> None:
        """Subscribe to Bridge pushes."""
        self.async_on_remove(
            self.runtime.subscribe_state(
                self.device_id, self.state_key, self.async_write_ha_state
            )
        )


class SmartThingsWebDeviceEntity(Entity):
    """Base entity attached to one SmartThings device."""

    _attr_should_poll = False
    _attr_has_entity_name = True

    def __init__(
        self,
        runtime: SmartThingsWebRuntime,
        device: BridgeDevice,
        suffix: str,
        name: str | None,
    ) -> None:
        self.runtime = runtime
        self.device_id = device.device_id
        if name is not None:
            self._attr_name = name
        self._attr_unique_id = f"{device.device_id}_{suffix}"
        matching_state = next(
            (state for state in device.states.values() if "_".join(state.key) == suffix),
            None,
        )
        object_name = (
            state_object_id_name(runtime.inventory, device, matching_state)
            if matching_state is not None
            else name if name is not None
            else None if suffix in _PRIMARY_DEVICE_ENTITY_SUFFIXES else suffix
        )
        primary_control = (
            name is None and suffix in _PRIMARY_CONTROL_DEVICE_ENTITY_SUFFIXES
        )
        self._attr_suggested_object_id = (
            suggested_primary_control_object_id(runtime, device)
            if primary_control
            else suggested_entity_object_id(runtime, device, object_name)
        )
        set_initial_entity_id(self, self._attr_suggested_object_id, runtime, device)
        self._attr_device_info = device_info_for(
            device,
            display_name=room_free_display_name(runtime, device),
        )
        _attach_visuals(self, device)

    @property
    def available(self) -> bool:
        """Return device availability."""
        device = self.runtime.inventory.devices.get(self.device_id)
        return device is not None and device.online

    @property
    def bridge_device(self) -> BridgeDevice | None:
        """Return the current device."""
        return self.runtime.inventory.devices.get(self.device_id)

    async def async_added_to_hass(self) -> None:
        """Subscribe to Bridge pushes."""
        self.async_on_remove(
            self.runtime.subscribe_device(self.device_id, self.async_write_ha_state)
        )


def _attach_visuals(entity: Entity, device: BridgeDevice) -> None:
    """Attach SmartThings artwork to a primary device entity.

    State-backed sensors keep their platform device-class icons so temperature,
    humidity, contact, battery, and similar rows remain distinguishable.
    """
    entity_picture = _entity_picture_for(device)
    if entity_picture is not None:
        entity._attr_entity_picture = entity_picture
    icon = device_icon_for(device)
    if icon is not None:
        entity._attr_icon = icon


def _offline_laundry_state_is_readable(device: BridgeDevice) -> bool:
    """Keep pushed laundry values visible while the appliance is powered down."""
    if (device.device_type or "").strip().lower() not in _LAUNDRY_APPLIANCE_TYPES:
        return False
    for state in device.states.values():
        value = str(state.value).strip().lower()
        if state.attribute == "switch" and value == "off":
            return True
        if state.attribute == "machineState" and value in {"none", "stop"}:
            return True
        if state.attribute == "operatingState" and value == "ready":
            return True
    return False
