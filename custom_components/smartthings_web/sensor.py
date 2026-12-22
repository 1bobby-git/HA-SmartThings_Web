"""Read-only sensors for SmartThings Web."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import re
from typing import Any

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity, SensorStateClass
from homeassistant.const import (
    EntityCategory,
    LIGHT_LUX,
    PERCENTAGE,
    UnitOfElectricCurrent,
    UnitOfElectricPotential,
    UnitOfEnergy,
    UnitOfPower,
    UnitOfTemperature,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartThingsWebConfigEntry
from .entity import SmartThingsWebDeviceEntity, SmartThingsWebEntity, device_icon_for, migrate_entity_original_name
from .hub import hub_attributes, hub_info
from .models import (
    BridgeDevice,
    BridgeState,
    SmartThingsWebRuntime,
    disambiguated_state_names,
    firmware_states,
    is_image_device,
    sensor_extra_attributes,
    sensor_native_value,
    sensor_state_allowed,
    primary_domain_ownership,
    sensor_state_owned_by_primary_domain,
    state_has_entity_value,
    signal_metrics_native_value,
    web_state_label,
)
from .vehicle import VehicleSensor, vehicle_sensor_for_state, vehicle_state_hidden_from_sensor


# Home Assistant adds a list of new entities without a break, one event each, while
# every open dashboard can only queue 4096 of them. Large homes have more sensors
# than that, so the first list goes out in parts with a moment to send them.
_INITIAL_ADD_BATCH_SIZE = 128
_INITIAL_ADD_BATCH_PAUSE = 0.02


@dataclass(frozen=True)
class SensorDescription:
    name: str
    translation_key: str | None = None
    device_class: SensorDeviceClass | None = None
    state_class: SensorStateClass | None = SensorStateClass.MEASUREMENT
    default_unit: str | None = None
    entity_category: EntityCategory | None = None
    enabled_default: bool = True


SENSOR_STATES = {
    "temperature": SensorDescription(
        "Temperature",
        "temperature",
        SensorDeviceClass.TEMPERATURE,
        default_unit=UnitOfTemperature.CELSIUS,
    ),
    "humidity": SensorDescription(
        "Humidity", "humidity", SensorDeviceClass.HUMIDITY, default_unit=PERCENTAGE
    ),
    "battery": SensorDescription(
        "Battery",
        "battery",
        SensorDeviceClass.BATTERY,
        default_unit=PERCENTAGE,
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "power": SensorDescription(
        "Power", "power", SensorDeviceClass.POWER, default_unit=UnitOfPower.WATT
    ),
    "energy": SensorDescription(
        "Energy",
        "energy",
        SensorDeviceClass.ENERGY,
        SensorStateClass.TOTAL_INCREASING,
        UnitOfEnergy.KILO_WATT_HOUR,
    ),
    "voltage": SensorDescription(
        "Voltage",
        "voltage",
        SensorDeviceClass.VOLTAGE,
        default_unit=UnitOfElectricPotential.VOLT,
    ),
    "current": SensorDescription(
        "Current",
        "current",
        SensorDeviceClass.CURRENT,
        default_unit=UnitOfElectricCurrent.AMPERE,
    ),
    "illuminance": SensorDescription(
        "Illuminance",
        "illuminance",
        SensorDeviceClass.ILLUMINANCE,
        default_unit=LIGHT_LUX,
    ),
    "carbonDioxide": SensorDescription(
        "Carbon dioxide", "carbon_dioxide", SensorDeviceClass.CO2, default_unit="ppm"
    ),
    "fineDustLevel": SensorDescription(
        "PM2.5", "fine_dust", SensorDeviceClass.PM25, default_unit="µg/m³"
    ),
    "veryFineDustLevel": SensorDescription(
        "PM1", "very_fine_dust", SensorDeviceClass.PM1, default_unit="µg/m³"
    ),
    "dustLevel": SensorDescription(
        "PM10", "dust", SensorDeviceClass.PM10, default_unit="µg/m³"
    ),
    "rssi": SensorDescription(
        "RSSI",
        "rssi",
        SensorDeviceClass.SIGNAL_STRENGTH,
        default_unit="dBm",
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "lqi": SensorDescription(
        "LQI",
        "lqi",
        state_class=None,
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "signalMetrics": SensorDescription(
        "Received Signal Metrics",
        "signal_metrics",
        state_class=None,
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "airQuality": SensorDescription(
        "Air quality", "air_quality", default_unit="CAQI"
    ),
    "atmosphericPressure": SensorDescription(
        "Atmospheric pressure",
        "atmospheric_pressure",
        SensorDeviceClass.ATMOSPHERIC_PRESSURE,
    ),
    "filterLifeRemaining": SensorDescription(
        "Filter life remaining", "filter_life_remaining", default_unit=PERCENTAGE
    ),
    "tvocLevel": SensorDescription(
        "TVOC",
        "tvoc",
        SensorDeviceClass.VOLATILE_ORGANIC_COMPOUNDS_PARTS,
        default_unit="ppm",
    ),
    "formaldehydeLevel": SensorDescription(
        "Formaldehyde", "formaldehyde", default_unit="ppm"
    ),
    "odorLevel": SensorDescription("Odor", "odor", state_class=None),
    "soundPressureLevel": SensorDescription(
        "Sound pressure",
        "sound_pressure",
        SensorDeviceClass.SOUND_PRESSURE,
        default_unit="dB",
    ),
    "peopleCounter": SensorDescription("People", "people", state_class=SensorStateClass.MEASUREMENT),
    "remainingTime": SensorDescription(
        "Remaining time", "remaining_time", SensorDeviceClass.DURATION, default_unit="min"
    ),
    "operationTime": SensorDescription(
        "Operation time", "operation_time", SensorDeviceClass.DURATION, default_unit="min"
    ),
    "checkInterval": SensorDescription(
        "Check interval",
        "check_interval",
        SensorDeviceClass.DURATION,
        default_unit="s",
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "imageTransferProgress": SensorDescription(
        "Image transfer progress",
        "image_transfer_progress",
        default_unit=PERCENTAGE,
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "captureTime": SensorDescription(
        "Capture time", "capture_time", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "clip": SensorDescription(
        "Clip metadata", "clip", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "image": SensorDescription(
        "Image metadata", "image", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "stream": SensorDescription(
        "Stream metadata", "stream", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "supportedSoundTypes": SensorDescription(
        "Supported sound types",
        "supported_sound_types",
        state_class=None,
        entity_category=EntityCategory.DIAGNOSTIC,
    ),
    "status": SensorDescription(
        "Status", "status", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "healthStatus": SensorDescription(
        "Health status", "health_status", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "DeviceWatch-DeviceStatus": SensorDescription(
        "Device status", "device_status", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
    "value": SensorDescription(
        "Value", "value", state_class=None, entity_category=EntityCategory.DIAGNOSTIC
    ),
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Create supported sensors."""
    runtime = entry.runtime_data
    known: set[str] = set()
    migrated_names: dict[str, str] = {}

    def discover() -> list[SensorEntity]:
        entities: list[SensorEntity] = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id:
                continue
            image_device = is_image_device(device)
            firmware_keys = {item.key for item in firmware_states(device).values()}
            ownership = primary_domain_ownership(device)
            candidates: list[tuple[BridgeState, SensorDescription, str | None]] = []
            for state in device.states.values():
                if not state_has_entity_value(state):
                    continue
                if vehicle_state_hidden_from_sensor(state):
                    continue
                if not sensor_state_allowed(
                    state.attribute,
                    firmware=state.key in firmware_keys,
                    image_device=image_device,
                    primary_domain=sensor_state_owned_by_primary_domain(
                        device, state, ownership
                    ),
                ):
                    continue
                vehicle = vehicle_sensor_for_state(state)
                description = (_vehicle_description(vehicle) if vehicle else None) or SENSOR_STATES.get(state.attribute) or SensorDescription(
                    _attribute_name(state.attribute),
                    state_class=None,
                    entity_category=EntityCategory.DIAGNOSTIC,
                )
                candidates.append((state, description, web_state_label(device, state)))
            name_overrides = disambiguated_state_names(
                (
                    (state, web_label or description.name)
                    for state, description, web_label in candidates
                ),
                all_states=device.states.values(),
            )
            for state, description, web_label in candidates:
                unique_id = "_".join((device.device_id, *state.key))
                name_override = name_overrides.get(state.key) or web_label
                if (
                    name_override is not None
                    and migrated_names.get(unique_id) != name_override
                ):
                    migrate_entity_original_name(
                        hass,
                        "sensor",
                        unique_id,
                        name_override,
                    )
                    migrated_names[unique_id] = name_override
                if unique_id not in known:
                    known.add(unique_id)
                    entities.append(
                        SmartThingsWebSensor(
                            runtime,
                            device,
                            state,
                            description,
                            name_override=name_override,
                        )
                    )
            if hub_info(device) is not None and f"{device.device_id}_hub_firmware" not in known:
                known.add(f"{device.device_id}_hub_firmware")
                entities.append(SmartThingsWebHubFirmwareSensor(runtime, device))
        return entities

    def discover_and_add() -> None:
        if entities := discover():
            async_add_entities(entities)

    initial = discover()
    # Subscribe before the first pause: everything in the first list is already
    # known, so an update in between adds only what is really new.
    entry.async_on_unload(runtime.subscribe(discover_and_add))
    for start in range(0, len(initial), _INITIAL_ADD_BATCH_SIZE):
        if start:
            await asyncio.sleep(_INITIAL_ADD_BATCH_PAUSE)
        async_add_entities(initial[start : start + _INITIAL_ADD_BATCH_SIZE])


class SmartThingsWebSensor(SmartThingsWebEntity, SensorEntity):
    """One pushed SmartThings scalar state."""

    def __init__(
        self,
        runtime: SmartThingsWebRuntime,
        device: BridgeDevice,
        state: BridgeState,
        description: SensorDescription,
        name_override: str | None = None,
    ) -> None:
        name = (
            name_override
            if name_override is not None
            else None if description.translation_key else description.name
        )
        super().__init__(
            runtime,
            device,
            state,
            name,
        )
        self.description = description
        self._attr_translation_key = (
            None if name_override is not None else description.translation_key
        )
        self._attr_entity_category = description.entity_category
        self._attr_entity_registry_enabled_default = description.enabled_default
        numeric_value = type(state.value) in (int, float)
        self._attr_device_class = description.device_class if numeric_value else None
        self._attr_state_class = description.state_class if numeric_value else None
        if description.device_class is None and (icon := device_icon_for(device)) is not None:
            self._attr_icon = icon

    @property
    def native_value(self) -> Any:
        """Return the current scalar value."""
        state = self.bridge_state
        if state is None:
            return None
        if state.attribute == "signalMetrics":
            return signal_metrics_native_value(state.value, state.updated_at)
        if (
            self._attr_device_class is not None or self._attr_state_class is not None
        ) and type(state.value) not in (int, float):
            return None
        return sensor_native_value(state.value)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Expose normalized complex values without forcing them into HA's state string."""
        state = self.bridge_state
        return sensor_extra_attributes(state.value) if state else {}

    @property
    def native_unit_of_measurement(self) -> str | None:
        """Return the reported unit."""
        state = self.bridge_state
        if state and type(state.value) not in (int, float):
            return None
        if state and state.unit:
            return {
                "C": "°C",
                "F": "°F",
                "sec": "s",
                "Sec": "s",
                "mins": "min",
                "Î¼g/m^3": "µg/m³",
                "µg/m^3": "µg/m³",
            }.get(state.unit, state.unit)
        return self.description.default_unit


def _attribute_name(attribute: str) -> str:
    """Turn normalized camelCase attributes into readable entity names."""
    return re.sub(r"(?<!^)(?=[A-Z])", " ", attribute).replace("_", " ").strip().title()


def _vehicle_description(vehicle: VehicleSensor) -> SensorDescription:
    """Map a connected-vehicle state onto a regular sensor description."""
    return SensorDescription(
        vehicle.translation_key.replace("_", " ").capitalize(),
        vehicle.translation_key,
        SensorDeviceClass(vehicle.device_class) if vehicle.device_class else None,
        SensorStateClass(vehicle.state_class) if vehicle.state_class else None,
        vehicle.default_unit,
        EntityCategory.DIAGNOSTIC if vehicle.diagnostic else None,
    )


class SmartThingsWebHubFirmwareSensor(SmartThingsWebDeviceEntity, SensorEntity):
    """Hub firmware, with radio and protocol facts the Advanced web shows."""

    _attr_entity_category = EntityCategory.DIAGNOSTIC
    _attr_translation_key = "hub_firmware"
    _attr_icon = "mdi:router-network"

    def __init__(self, runtime: SmartThingsWebRuntime, device: BridgeDevice) -> None:
        super().__init__(runtime, device, "hub_firmware", None)

    @property
    def available(self) -> bool:
        return hub_info(self.runtime.inventory.devices.get(self.device_id)) is not None

    @property
    def native_value(self) -> str | None:
        info = hub_info(self.runtime.inventory.devices.get(self.device_id))
        return info.firmware_version if info is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        info = hub_info(self.runtime.inventory.devices.get(self.device_id))
        return hub_attributes(info) if info is not None else {}
