"""Device trackers for SmartThings devices that publish ``geolocation``."""

from __future__ import annotations

from homeassistant.components.device_tracker import SourceType, TrackerEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartThingsWebConfigEntry
from .entity import SmartThingsWebDeviceEntity
from .geolocation import device_geolocation, geolocation_components, tracker_suffix
from .models import BridgeDevice, SmartThingsWebRuntime


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add one tracker per component once it reports a real position."""
    runtime = entry.runtime_data
    known: set[str] = set()

    def discover() -> None:
        entities = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id:
                continue
            for component in geolocation_components(device):
                unique_id = f"{device.device_id}_{tracker_suffix(device, component)}"
                if unique_id in known or device_geolocation(device, component) is None:
                    continue
                known.add(unique_id)
                entities.append(SmartThingsWebTracker(runtime, device, component))
        if entities:
            async_add_entities(entities)

    discover()
    entry.async_on_unload(runtime.subscribe(discover))


class SmartThingsWebTracker(SmartThingsWebDeviceEntity, TrackerEntity):
    """Position that SmartThings publishes for a tag, phone or other device."""

    _attr_name = None

    def __init__(
        self, runtime: SmartThingsWebRuntime, device: BridgeDevice, component: str
    ) -> None:
        super().__init__(runtime, device, tracker_suffix(device, component), None)
        self._component = component

    @property
    def available(self) -> bool:
        """A tag can be out of Bluetooth range; its last position stays valid."""
        device = self.bridge_device
        return device is not None and device_geolocation(device, self._component) is not None

    @property
    def source_type(self) -> SourceType:
        return SourceType.GPS

    @property
    def latitude(self) -> float | None:
        position = device_geolocation(self.bridge_device, self._component)
        return position.latitude if position is not None else None

    @property
    def longitude(self) -> float | None:
        position = device_geolocation(self.bridge_device, self._component)
        return position.longitude if position is not None else None

    @property
    def location_accuracy(self) -> int:
        position = device_geolocation(self.bridge_device, self._component)
        return position.accuracy if position is not None and position.accuracy is not None else 0

    @property
    def extra_state_attributes(self) -> dict[str, object]:
        position = device_geolocation(self.bridge_device, self._component)
        return dict(position.attributes) if position is not None else {}
