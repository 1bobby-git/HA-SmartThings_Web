"""SmartTag / geolocation device tracker."""

from __future__ import annotations

from enum import Enum
import json
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = sys.modules.setdefault("smartthings_web", ModuleType("smartthings_web"))
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]
package.SmartThingsWebConfigEntry = object  # type: ignore[attr-defined]

sys.modules.setdefault("homeassistant", ModuleType("homeassistant"))
sys.modules.setdefault("homeassistant.components", ModuleType("homeassistant.components"))
tracker_module = ModuleType("homeassistant.components.device_tracker")


class SourceType(str, Enum):
    GPS = "gps"


class TrackerEntity:
    """Minimal HA tracker entity stub."""


tracker_module.SourceType = SourceType  # type: ignore[attr-defined]
tracker_module.TrackerEntity = TrackerEntity  # type: ignore[attr-defined]
sys.modules["homeassistant.components.device_tracker"] = tracker_module

core_module = sys.modules.setdefault("homeassistant.core", ModuleType("homeassistant.core"))
core_module.HomeAssistant = getattr(core_module, "HomeAssistant", object)  # type: ignore[attr-defined]
sys.modules.setdefault("homeassistant.helpers", ModuleType("homeassistant.helpers"))
entity_platform = sys.modules.setdefault(
    "homeassistant.helpers.entity_platform", ModuleType("homeassistant.helpers.entity_platform")
)
entity_platform.AddConfigEntryEntitiesCallback = object  # type: ignore[attr-defined]

entity_module = ModuleType("smartthings_web.entity")


class SmartThingsWebDeviceEntity:
    """Minimal integration device entity stub."""

    def __init__(self, runtime: object, device: object, suffix: str, name: str | None) -> None:
        self.runtime = runtime
        self.device_id = device.device_id  # type: ignore[attr-defined]
        self._attr_unique_id = f"{self.device_id}_{suffix}"

    @property
    def bridge_device(self):
        return self.runtime.inventory.devices.get(self.device_id)


entity_module.SmartThingsWebDeviceEntity = SmartThingsWebDeviceEntity  # type: ignore[attr-defined]
_previous_entity_module = sys.modules.get("smartthings_web.entity")
sys.modules["smartthings_web.entity"] = entity_module
sys.modules.pop("smartthings_web.device_tracker", None)

from smartthings_web.device_tracker import SmartThingsWebTracker, async_setup_entry  # noqa: E402
from smartthings_web.geolocation import device_geolocation  # noqa: E402
from smartthings_web.models import (  # noqa: E402
    BridgeDevice,
    BridgeInventory,
    BridgeState,
    SmartThingsWebRuntime,
    sensor_state_owned_by_primary_domain,
)

if _previous_entity_module is not None:
    sys.modules["smartthings_web.entity"] = _previous_entity_module

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "smarttag-geolocation.json").read_text(encoding="utf-8")
)
ROLES = {"geolocation": "geolocation"}


def _tag(name: str, *, roles: dict[str, str] = ROLES) -> BridgeDevice:
    """Build a device the way the Bridge publishes it: aliased ids, semantic roles."""
    states: dict[tuple[str, str, str], BridgeState] = {}
    for component, capabilities in FIXTURE["devices"][name]["components"].items():
        for capability, attributes in capabilities.items():
            for attribute, payload in attributes.items():
                state = BridgeState(
                    f"identifier_{component}",
                    "identifier_" + capability.replace(".", "_"),
                    attribute,
                    payload["value"],
                    payload.get("unit"),
                    "2026-12-19T11:00:00Z",
                    "main" if component == "main" else None,
                    roles.get(capability),
                )
                states[state.key] = state
    return BridgeDevice(f"dev_{name}", "loc_001", "room_001", "투싼", "bleD2D", True, states=states)


def _state(device: BridgeDevice, attribute: str) -> BridgeState:
    return next(state for state in device.states.values() if state.attribute == attribute)


def _runtime(*devices: BridgeDevice) -> SmartThingsWebRuntime:
    inventory = BridgeInventory(1, True, "0.1.128", "4:test", {"loc_001": "Home"},
                                {"room_001": ("loc_001", "차")},
                                {device.device_id: device for device in devices})
    return SmartThingsWebRuntime(object(), "loc_001", inventory)


class SmartThingsWebTrackerTests(unittest.IsolatedAsyncioTestCase):
    async def _setup(self, *devices: BridgeDevice) -> tuple[list[object], list]:
        callbacks: list = []
        runtime = _runtime(*devices)
        runtime.subscribe = lambda callback: callbacks.append(callback) or (lambda: None)  # type: ignore[method-assign]
        entry = SimpleNamespace(runtime_data=runtime, async_on_unload=lambda _callback: None)
        added: list[object] = []
        await async_setup_entry(object(), entry, added.extend)
        return added, callbacks

    async def test_located_tag_becomes_a_gps_tracker(self) -> None:
        added, _ = await self._setup(_tag("smarttag_located"))
        self.assertEqual([type(item) for item in added], [SmartThingsWebTracker])
        tracker = added[0]
        self.assertEqual(tracker._attr_unique_id, "dev_smarttag_located_geolocation")
        self.assertIs(tracker.available, True)
        self.assertEqual(tracker.source_type, SourceType.GPS)
        self.assertEqual((tracker.latitude, tracker.longitude), (37.5665, 126.978))
        self.assertEqual(tracker.location_accuracy, 12)
        self.assertEqual(tracker.extra_state_attributes, {
            "method": "gps",
            "last_update_time": "2026-12-19T11:00:00.000Z",
            "heading": 90,
            "speed": 0,
        })

    async def test_empty_geolocation_creates_no_tracker_until_a_position_arrives(self) -> None:
        device = _tag("smarttag_empty")
        added, callbacks = await self._setup(device)
        self.assertEqual(added, [])

        _state(device, "latitude").value = 35.1796
        _state(device, "longitude").value = 129.0756
        for callback in callbacks:
            callback()
            callback()
        self.assertEqual(len(added), 1)
        self.assertEqual(added[0].latitude, 35.1796)
        self.assertEqual(added[0].location_accuracy, 0)

    async def test_rejects_placeholders_and_out_of_range_coordinates(self) -> None:
        device = _tag("smarttag_located")
        for latitude, longitude in ((0, 0), (91, 10), (10, 181), (True, 10), ("37.5", 126.9),
                                    (float("nan"), 126.9), (None, 126.9)):
            _state(device, "latitude").value = latitude
            _state(device, "longitude").value = longitude
            with self.subTest((latitude, longitude)):
                self.assertIsNone(device_geolocation(device, "identifier_main"))
        added, _ = await self._setup(device)
        self.assertEqual(added, [])

    async def test_tracker_turns_unavailable_when_the_position_is_cleared(self) -> None:
        device = _tag("smarttag_located")
        added, _ = await self._setup(device)
        _state(device, "latitude").value = None
        self.assertIs(added[0].available, False)
        self.assertIsNone(added[0].latitude)
        self.assertEqual(added[0].extra_state_attributes, {})

    async def test_requires_the_bridge_geolocation_role(self) -> None:
        added, _ = await self._setup(_tag("smarttag_located", roles={}))
        self.assertEqual(added, [])

    async def test_find_position_from_the_bridge_marks_stale_positions(self) -> None:
        added, _ = await self._setup(_tag("smarttag_find"))
        self.assertEqual(len(added), 1)
        tracker = added[0]
        self.assertEqual((tracker.latitude, tracker.longitude), (37.1000001, 127.1000001))
        self.assertEqual(tracker.location_accuracy, 23)
        self.assertEqual(tracker.extra_state_attributes, {
            "method": "wifi",
            "last_update_time": "2026-10-05T22:50:28.424Z",
            "speed": 0,
            "valid": False,
        })
        device = _tag("smarttag_find")
        self.assertTrue(sensor_state_owned_by_primary_domain(device, _state(device, "valid")))

    def test_coordinates_are_not_raw_sensors(self) -> None:
        device = _tag("smarttag_located")
        for attribute in ("latitude", "longitude", "accuracy", "lastUpdateTime", "method"):
            with self.subTest(attribute):
                self.assertTrue(sensor_state_owned_by_primary_domain(device, _state(device, attribute)))
        self.assertFalse(sensor_state_owned_by_primary_domain(device, _state(device, "battery")))


if __name__ == "__main__":
    unittest.main()
