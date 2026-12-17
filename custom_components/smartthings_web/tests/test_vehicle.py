"""Connected-vehicle roles built from the public SmartThings vehicle capabilities.

The fixture holds the capability definitions captured read-only from the Advanced
web. No vehicle was available, so these tests pin the contract, not live behaviour.
"""

from __future__ import annotations

import json
from pathlib import Path
import sys
from types import ModuleType
import unittest

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = sys.modules.setdefault("smartthings_web", ModuleType("smartthings_web"))
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]

from smartthings_web.models import (  # noqa: E402
    BridgeCommandArgument,
    BridgeCommandDescriptor,
    BridgeDevice,
    BridgeState,
)
from smartthings_web.vehicle import (  # noqa: E402
    VEHICLE_BINARY_STATES,
    VEHICLE_HIDDEN_STATES,
    VEHICLE_SENSOR_STATES,
    VEHICLE_STATE_ROLES,
    build_hvac_remote_argument,
    vehicle_binary_for_state,
    vehicle_binary_is_on,
    vehicle_command,
    vehicle_door_is_locked,
    vehicle_door_lock_for_state,
    vehicle_hvac_commands,
    vehicle_state_hidden_from_sensor,
    vehicle_toggle_for_state,
    vehicle_toggle_is_on,
)
from smartthings_web.vehicle_schema import (  # noqa: E402
    parse_hvac_remote_schema,
    valid_hvac_remote_argument,
)

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "vehicle-capabilities.json").read_text(encoding="utf-8")
)
DEFINITIONS = {item["id"]: item for item in FIXTURE["definitions"]}

# What the Bridge publishes after normalizing vehicleHvacRemoteSwitch.on(hvacRemote).
HVAC_SCHEMA = {
    "type": "object",
    "properties": {
        "ignitionDuration": {"type": "integer", "minimum": 0, "maximum": 100},
        "temperature": {
            "type": "object",
            "properties": {
                "value": {"type": "number", "minimum": -460, "maximum": 10000},
                "unit": {"type": "string", "enum": ["F", "C"]},
            },
            "required": ["value", "unit"],
            "additionalProperties": False,
        },
        "defog": {"type": "string", "enum": ["on", "off"]},
    },
    "required": [],
    "additionalProperties": False,
}


def descriptor(role: str, command: str, *, capability: str = "identifier_cap",
               arguments: tuple[BridgeCommandArgument, ...] = (),
               confirmation: str = "accepted_receipt") -> BridgeCommandDescriptor:
    return BridgeCommandDescriptor(
        component="identifier_main", capability=capability, capability_version=1, command=command,
        arguments=arguments, transport="advanced", confirmation=confirmation, label=command,
        label_source="capability", component_role="main", capability_role=role,
    )


def state(role: str, attribute: str, value: object, capability: str = "identifier_cap") -> BridgeState:
    return BridgeState("identifier_main", capability, attribute, value, None, None, "main", role)


def device(*commands: BridgeCommandDescriptor, states: tuple[BridgeState, ...] = ()) -> BridgeDevice:
    return BridgeDevice(
        device_id="dev_car", location_id="loc_001", room_id=None, name="Car", device_type=None,
        online=True, states={item.key: item for item in states}, commands=commands,
    )


HVAC_ON = descriptor("vehiclehvacremoteswitch", "on", capability="identifier_hvac", arguments=(
    BridgeCommandArgument("hvacRemote", True, False, HVAC_SCHEMA),))
HVAC_OFF = descriptor("vehiclehvacremoteswitch", "off", capability="identifier_hvac")


class VehicleFixtureCoverageTest(unittest.TestCase):
    def test_every_fixture_attribute_has_one_vehicle_mapping(self) -> None:
        roles = {item.lower() for item in DEFINITIONS}
        self.assertEqual(roles, set(VEHICLE_STATE_ROLES))
        for capability_id, definition in DEFINITIONS.items():
            for attribute in definition["attributes"]:
                key = (capability_id.lower(), attribute)
                owners = [key in VEHICLE_BINARY_STATES, key in VEHICLE_SENSOR_STATES, key in VEHICLE_HIDDEN_STATES]
                self.assertEqual(sum(owners), 1, key)

    def test_binary_values_come_from_the_published_enums(self) -> None:
        for (role, attribute), item in VEHICLE_BINARY_STATES.items():
            definition = next(value for key, value in DEFINITIONS.items() if key.lower() == role)
            published = set(definition["attributes"][attribute]["schema"]["properties"]["value"]["enum"])
            self.assertIn(item.on_value, published, attribute)
            self.assertTrue(item.known_values <= published, attribute)

    def test_door_lock_and_unlock_make_a_lock_not_a_switch(self) -> None:
        car = device(descriptor("vehicledoorstate", "lock"), descriptor("vehicledoorstate", "unlock"),
                     states=(state("vehicledoorstate", "lockState", "locked"),))
        lock_state = car.states[("identifier_main", "identifier_cap", "lockState")]
        self.assertTrue(vehicle_door_lock_for_state(car, lock_state))
        self.assertIsNone(vehicle_toggle_for_state(car, lock_state))
        self.assertEqual(vehicle_binary_for_state(lock_state).device_class, "lock")

    def test_door_lock_needs_both_no_argument_receipt_commands(self) -> None:
        lock_state = state("vehicledoorstate", "lockState", "locked")
        arg = BridgeCommandArgument("code", True, False, {"type": "string"})
        for commands in (
            (descriptor("vehicledoorstate", "lock"),),
            (descriptor("vehicledoorstate", "lock"), descriptor("vehicledoorstate", "unlock", arguments=(arg,))),
            (descriptor("vehicledoorstate", "lock"), descriptor("vehicledoorstate", "unlock", confirmation="state")),
            (descriptor("vehicledoorstate", "lock"), descriptor("vehicledoorstate", "unlock", capability="identifier_other")),
            (descriptor("lock", "lock"), descriptor("lock", "unlock")),
        ):
            car = device(*commands, states=(lock_state,))
            self.assertFalse(vehicle_door_lock_for_state(car, car.states[lock_state.key]), commands)

    def test_only_the_lock_state_carries_the_door_lock(self) -> None:
        car = device(descriptor("vehicledoorstate", "lock"), descriptor("vehicledoorstate", "unlock"),
                     states=(state("vehicledoorstate", "doors", "closed"),))
        doors = next(iter(car.states.values()))
        self.assertFalse(vehicle_door_lock_for_state(car, doors))

    def test_door_lock_state_reads_only_known_values(self) -> None:
        self.assertIs(vehicle_door_is_locked("locked"), True)
        self.assertIs(vehicle_door_is_locked("unlocked"), False)
        for value in ("unknown", None, "", "LOCKED"):
            self.assertIsNone(vehicle_door_is_locked(value), value)
        published = set(DEFINITIONS["vehicleDoorState"]["attributes"]["lockState"]["schema"]["properties"]["value"]["enum"])
        self.assertTrue({"locked", "unlocked"} <= published)


class VehicleStatesTest(unittest.TestCase):
    def test_lock_state_unknown_reads_unknown(self) -> None:
        item = VEHICLE_BINARY_STATES[("vehicledoorstate", "lockState")]
        self.assertTrue(vehicle_binary_is_on(item, "unlocked"))
        self.assertFalse(vehicle_binary_is_on(item, "locked"))
        self.assertIsNone(vehicle_binary_is_on(item, "unknown"))

    def test_locked_door_reads_closed(self) -> None:
        item = VEHICLE_BINARY_STATES[("vehicledoorstate", "frontLeftDoor")]
        self.assertFalse(vehicle_binary_is_on(item, "locked"))
        self.assertTrue(vehicle_binary_is_on(item, "open"))

    def test_private_and_binary_states_stay_out_of_sensors(self) -> None:
        for key in (("vehicleinformation", "vehicleId"), ("vehicleinformation", "vehiclePlate"),
                    ("vehicleinformation", "vehicleImage"), ("vehicledoorstate", "frontLeftDoor")):
            self.assertTrue(vehicle_state_hidden_from_sensor(state(*key, "x")), key)
        self.assertFalse(vehicle_state_hidden_from_sensor(state("vehicleodometer", "odometerReading", 1)))
        self.assertFalse(vehicle_state_hidden_from_sensor(state(None, "vehicleId", "x")))  # type: ignore[arg-type]

    def test_units_and_classes(self) -> None:
        self.assertEqual(VEHICLE_SENSOR_STATES[("vehicleodometer", "odometerReading")].state_class, "total_increasing")
        self.assertEqual(VEHICLE_SENSOR_STATES[("vehiclebattery", "chargingRemainTime")].default_unit, "min")
        self.assertTrue(VEHICLE_SENSOR_STATES[("vehicleinformation", "vehicleModel")].diagnostic)


class VehicleTogglesTest(unittest.TestCase):
    def test_engine_toggle_needs_both_published_commands(self) -> None:
        engine = state("vehicleengine", "engineState", "off")
        start = descriptor("vehicleengine", "startEngine")
        stop = descriptor("vehicleengine", "stopEngine")
        self.assertIsNotNone(vehicle_toggle_for_state(device(start, stop, states=(engine,)), engine))
        self.assertIsNone(vehicle_toggle_for_state(device(start, states=(engine,)), engine))
        state_confirmed = descriptor("vehicleengine", "stopEngine", confirmation="state")
        self.assertIsNone(vehicle_toggle_for_state(device(start, state_confirmed, states=(engine,)), engine))
        other_capability = descriptor("vehicleengine", "stopEngine", capability="identifier_other")
        self.assertIsNone(vehicle_toggle_for_state(device(start, other_capability, states=(engine,)), engine))

    def test_toggle_state_reports_only_known_values(self) -> None:
        engine = state("vehicleengine", "engineState", "off")
        car = device(descriptor("vehicleengine", "startEngine"), descriptor("vehicleengine", "stopEngine"),
                     states=(engine,))
        toggle = vehicle_toggle_for_state(car, engine)
        self.assertTrue(vehicle_toggle_is_on(toggle, "running"))
        self.assertTrue(vehicle_toggle_is_on(toggle, "starting"))
        self.assertFalse(vehicle_toggle_is_on(toggle, "off"))
        self.assertIsNone(vehicle_toggle_is_on(toggle, "unknown"))

    def test_charging_toggle(self) -> None:
        charging = state("vehiclebattery", "chargingState", "stopped")
        car = device(descriptor("vehiclebattery", "charge"), descriptor("vehiclebattery", "stop"),
                     states=(charging,))
        toggle = vehicle_toggle_for_state(car, charging)
        self.assertEqual((toggle.on_command, toggle.off_command), ("charge", "stop"))

    def test_ambiguous_command_is_not_used(self) -> None:
        start = descriptor("vehicleengine", "startEngine")
        self.assertIsNone(vehicle_command(device(start, start), "vehicleengine", "startEngine"))


class VehicleHvacTest(unittest.TestCase):
    def test_hvac_commands_need_the_bounded_schema(self) -> None:
        self.assertEqual(set(vehicle_hvac_commands(device(HVAC_ON, HVAC_OFF))), {"on", "off"})
        loose = descriptor("vehiclehvacremoteswitch", "on", arguments=(
            BridgeCommandArgument("hvacRemote", True, False, {"type": "object", "properties": {}}),))
        self.assertEqual(set(vehicle_hvac_commands(device(loose, HVAC_OFF))), {"off"})

    def test_default_argument(self) -> None:
        self.assertEqual(build_hvac_remote_argument(HVAC_SCHEMA, defaults=True), {
            "ignitionDuration": 10, "temperature": {"value": 22, "unit": "C"}, "defog": "off"})

    def test_partial_and_empty_arguments(self) -> None:
        self.assertEqual(build_hvac_remote_argument(HVAC_SCHEMA), {})
        self.assertEqual(build_hvac_remote_argument(HVAC_SCHEMA, temperature=72, temperature_unit="F"),
                         {"temperature": {"value": 72, "unit": "F"}})
        self.assertEqual(build_hvac_remote_argument(HVAC_SCHEMA, duration=5, defog="on"),
                         {"ignitionDuration": 5, "defog": "on"})

    def test_rejects_what_the_schema_does_not_allow(self) -> None:
        self.assertIsNone(build_hvac_remote_argument(HVAC_SCHEMA, duration=101))
        self.assertIsNone(build_hvac_remote_argument(HVAC_SCHEMA, temperature=22, temperature_unit="K"))
        without_defog = json.loads(json.dumps(HVAC_SCHEMA))
        del without_defog["properties"]["defog"]
        self.assertIsNone(build_hvac_remote_argument(without_defog, defog="on"))
        self.assertEqual(build_hvac_remote_argument(without_defog, defaults=True),
                         {"ignitionDuration": 10, "temperature": {"value": 22, "unit": "C"}})
        fahrenheit_only = json.loads(json.dumps(HVAC_SCHEMA))
        fahrenheit_only["properties"]["temperature"]["properties"]["unit"]["enum"] = ["F"]
        self.assertEqual(build_hvac_remote_argument(fahrenheit_only, defaults=True),
                         {"ignitionDuration": 10, "defog": "off"})

    def test_schema_parser_fails_closed(self) -> None:
        self.assertEqual(parse_hvac_remote_schema(HVAC_SCHEMA), HVAC_SCHEMA)
        for change in (
            lambda s: s.update(additionalProperties=True),
            lambda s: s["properties"].update(seatHeat={"type": "string", "enum": ["on"]}),
            lambda s: s["properties"]["defog"].update(enum=["on", "auto"]),
            lambda s: s["properties"]["ignitionDuration"].update(maximum=1000),
            lambda s: s["properties"]["temperature"]["properties"]["unit"].update(enum=["K"]),
            lambda s: s.update(required=["seatHeat"]),
            lambda s: s.update(title="HvacRemoteMap"),
        ):
            schema = json.loads(json.dumps(HVAC_SCHEMA))
            change(schema)
            self.assertIsNone(parse_hvac_remote_schema(schema), schema)

    def test_argument_validation(self) -> None:
        self.assertTrue(valid_hvac_remote_argument(HVAC_SCHEMA, {}))
        for value in ({"ignitionDuration": True}, {"ignitionDuration": 2.0}, {"temperature": {"value": 22}},
                      {"temperature": {"value": True, "unit": "C"}}, {"defog": "auto"}, {"extra": 1}, []):
            self.assertFalse(valid_hvac_remote_argument(HVAC_SCHEMA, value), value)


if __name__ == "__main__":
    unittest.main()
