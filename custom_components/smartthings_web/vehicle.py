"""Connected-vehicle roles from the public SmartThings vehicle capabilities.

Built from the capability definitions and presentations that the Advanced web
publishes; no connected vehicle was available, so live receipts, units and
manufacturer support are not verified. Door lock/unlock is offered only for the
vehicleDoorState capability; every other lock stays blocked by the Bridge.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .models import BridgeCommandDescriptor, BridgeDevice, BridgeState
from .vehicle_schema import parse_hvac_remote_schema, valid_hvac_remote_argument

VEHICLE_STATE_ROLES = frozenset({
    "drivingstatus",
    "vehiclebattery",
    "vehicledoorstate",
    "vehicleengine",
    "vehiclefuellevel",
    "vehiclehvac",
    "vehiclehvacremoteswitch",
    "vehicleinformation",
    "vehicleodometer",
    "vehiclerange",
    "vehicletirepressuremonitor",
    "vehiclewarning",
    "vehiclewindowstate",
})

# Receipt-only commands: the car answers after it acts, so allow the Bridge's maximum POST bound.
VEHICLE_COMMAND_TIMEOUT = 60
HVAC_ROLE = "vehiclehvacremoteswitch"
DOOR_LOCK_ROLE = "vehicledoorstate"
DOOR_LOCK_ATTRIBUTE = "lockState"
HVAC_DEFAULT_ARGUMENT: dict[str, Any] = {
    "ignitionDuration": 10,
    "temperature": {"value": 22, "unit": "C"},
    "defog": "off",
}


@dataclass(frozen=True)
class VehicleToggle:
    """A state that its own capability turns on and off with two commands."""

    role: str
    attribute: str
    on_command: str
    off_command: str
    on_values: frozenset[str]
    off_values: frozenset[str]
    translation_key: str


VEHICLE_TOGGLES = (
    VehicleToggle("vehicleengine", "engineState", "startEngine", "stopEngine",
                  frozenset({"running", "starting"}), frozenset({"off"}), "vehicle_engine"),
    VehicleToggle("vehiclebattery", "chargingState", "charge", "stop",
                  frozenset({"charging"}), frozenset({"stopped"}), "vehicle_charging"),
)


@dataclass(frozen=True)
class VehicleBinary:
    translation_key: str
    on_value: str
    known_values: frozenset[str]
    device_class: str | None
    diagnostic: bool = False


def _doors(keys: tuple[str, ...], kind: str, values: frozenset[str]) -> dict[str, VehicleBinary]:
    return {key: VehicleBinary(f"vehicle_{_snake(key)}", "open", values, kind) for key in keys}


def _snake(value: str) -> str:
    return "".join(f"_{char.lower()}" if char.isupper() else char for char in value)


_WARNINGS = (
    "auxiliaryBattery", "brakeFluid", "electricVehicleBattery", "engineOil", "fuel", "lampWire",
    "smartKeyBattery", "tirePressureFrontLeft", "tirePressureFrontRight", "tirePressureRearLeft",
    "tirePressureRearRight", "washerFluid",
)

VEHICLE_BINARY_STATES: dict[tuple[str, str], VehicleBinary] = {
    **{("vehicledoorstate", key): item for key, item in _doors(
        ("frontLeftDoor", "frontRightDoor", "rearLeftDoor", "rearRightDoor"), "door",
        frozenset({"open", "closed", "locked"})).items()},
    ("vehicledoorstate", "lockState"): VehicleBinary(
        "vehicle_lock_state", "unlocked", frozenset({"locked", "unlocked"}), "lock"),
    **{("vehiclewindowstate", key): item for key, item in _doors(
        ("frontLeftWindow", "frontRightWindow", "rearLeftWindow", "rearRightWindow"), "window",
        frozenset({"open", "closed"})).items()},
    **{("vehiclewarning", key): VehicleBinary(
        f"vehicle_warning_{_snake(key)}", "warning", frozenset({"normal", "warning"}), "problem")
       for key in _WARNINGS},
    ("vehicletirepressuremonitor", "tirePressureState"): VehicleBinary(
        "vehicle_tire_pressure", "warn", frozenset({"normal", "warn"}), "problem"),
    ("drivingstatus", "drivingStatus"): VehicleBinary(
        "vehicle_driving", "driving", frozenset({"driving", "notDriving"}), "moving"),
    ("vehiclebattery", "chargingPlug"): VehicleBinary(
        "vehicle_charging_plug", "connected", frozenset({"connected", "disconnected"}), "plug"),
    ("vehiclehvac", "hvacState"): VehicleBinary(
        "vehicle_hvac", "on", frozenset({"on", "off"}), "running"),
    ("vehiclehvac", "defogState"): VehicleBinary(
        "vehicle_defog", "on", frozenset({"on", "off"}), "running"),
}


@dataclass(frozen=True)
class VehicleSensor:
    translation_key: str
    device_class: str | None = None
    state_class: str | None = None
    default_unit: str | None = None
    diagnostic: bool = False


VEHICLE_SENSOR_STATES: dict[tuple[str, str], VehicleSensor] = {
    ("vehiclebattery", "batteryLevel"): VehicleSensor("vehicle_battery_level", "battery", "measurement", "%"),
    ("vehiclebattery", "chargingRemainTime"): VehicleSensor(
        "vehicle_charging_remain_time", "duration", "measurement", "min"),
    ("vehiclebattery", "chargingDetail"): VehicleSensor("vehicle_charging_detail"),
    ("vehiclebattery", "chargingState"): VehicleSensor("vehicle_charging_state"),
    ("vehicleengine", "engineState"): VehicleSensor("vehicle_engine_state"),
    ("vehiclefuellevel", "fuelLevel"): VehicleSensor("vehicle_fuel_level", None, "measurement", "%"),
    ("vehicleodometer", "odometerReading"): VehicleSensor(
        "vehicle_odometer", "distance", "total_increasing", "km"),
    ("vehiclerange", "estimatedRemainingRange"): VehicleSensor(
        "vehicle_range", "distance", "measurement", "km"),
    ("vehiclehvac", "temperature"): VehicleSensor("vehicle_cabin_temperature", "temperature", "measurement"),
    ("vehiclehvac", "hvacSpeed"): VehicleSensor("vehicle_hvac_speed", None, "measurement"),
    **{("vehicleinformation", key): VehicleSensor(f"vehicle_{_snake(key[7:]).lstrip('_')}", diagnostic=True)
       for key in ("vehicleMake", "vehicleModel", "vehicleTrim", "vehicleYear", "vehicleColor")},
}

# Ranges and support lists describe other states; VIN, plate and photo stay out of entities.
VEHICLE_HIDDEN_STATES = frozenset({
    ("vehicledoorstate", "supportedAttributes"),
    ("vehiclewindowstate", "supportedAttributes"),
    ("vehiclewarning", "supportedAttributes"),
    ("vehiclehvac", "temperatureRange"),
    ("vehiclehvac", "hvacSpeedRange"),
    ("vehicleinformation", "vehicleId"),
    ("vehicleinformation", "vehiclePlate"),
    ("vehicleinformation", "vehicleImage"),
})


def vehicle_state_key(state: BridgeState) -> tuple[str, str] | None:
    """Return (role, attribute) for a state of a known vehicle capability."""
    role = (state.capability_role or "").lower()
    return (role, state.attribute) if role in VEHICLE_STATE_ROLES else None


def vehicle_binary_for_state(state: BridgeState) -> VehicleBinary | None:
    key = vehicle_state_key(state)
    return VEHICLE_BINARY_STATES.get(key) if key else None


def vehicle_sensor_for_state(state: BridgeState) -> VehicleSensor | None:
    key = vehicle_state_key(state)
    return VEHICLE_SENSOR_STATES.get(key) if key else None


def vehicle_state_hidden_from_sensor(state: BridgeState) -> bool:
    """Vehicle states that are binary sensors or private stay out of the sensor platform."""
    key = vehicle_state_key(state)
    return key is not None and (key in VEHICLE_HIDDEN_STATES or key in VEHICLE_BINARY_STATES)


def vehicle_binary_is_on(description: VehicleBinary, value: Any) -> bool | None:
    text = str(value) if value is not None else ""
    if text not in description.known_values:
        return None
    return text == description.on_value


def vehicle_command(
    device: BridgeDevice, role: str, command: str,
    component: str | None = None, capability: str | None = None,
) -> BridgeCommandDescriptor | None:
    """Return the single published receipt-only command, or None when absent or ambiguous."""
    matches = [
        item for item in device.commands
        if item.capability_role == role and item.command == command
        and item.transport == "advanced" and item.confirmation == "accepted_receipt"
        and (component is None or item.component == component)
        and (capability is None or item.capability == capability)
    ]
    return matches[0] if len(matches) == 1 else None


def vehicle_toggle_for_state(device: BridgeDevice, state: BridgeState) -> VehicleToggle | None:
    """Return the vehicle toggle when both of its published commands exist for this component."""
    key = vehicle_state_key(state)
    if key is None:
        return None
    for toggle in VEHICLE_TOGGLES:
        if (toggle.role, toggle.attribute) != key:
            continue
        on = vehicle_command(device, toggle.role, toggle.on_command, state.component, state.capability)
        off = vehicle_command(device, toggle.role, toggle.off_command, state.component, state.capability)
        if on is not None and off is not None and not on.arguments and not off.arguments:
            return toggle
    return None


def vehicle_toggle_is_on(toggle: VehicleToggle, value: Any) -> bool | None:
    text = str(value) if value is not None else ""
    if text in toggle.on_values:
        return True
    if text in toggle.off_values:
        return False
    return None


def vehicle_door_lock_for_state(device: BridgeDevice, state: BridgeState) -> bool:
    """True when this lockState has both published no-argument lock and unlock commands."""
    if vehicle_state_key(state) != (DOOR_LOCK_ROLE, DOOR_LOCK_ATTRIBUTE):
        return False
    lock = vehicle_command(device, DOOR_LOCK_ROLE, "lock", state.component, state.capability)
    unlock = vehicle_command(device, DOOR_LOCK_ROLE, "unlock", state.component, state.capability)
    return lock is not None and unlock is not None and not lock.arguments and not unlock.arguments


def vehicle_door_is_locked(value: Any) -> bool | None:
    """Only the car's own reported lockState decides; anything else is unknown."""
    text = str(value) if value is not None else ""
    if text == "locked":
        return True
    if text == "unlocked":
        return False
    return None


def vehicle_hvac_commands(device: BridgeDevice) -> dict[str, BridgeCommandDescriptor]:
    """Return the usable remote HVAC on/off commands of one vehicle."""
    result: dict[str, BridgeCommandDescriptor] = {}
    on = vehicle_command(device, HVAC_ROLE, "on")
    if (on is not None and len(on.arguments) == 1 and on.arguments[0].required
            and not on.arguments[0].sensitive
            and parse_hvac_remote_schema(on.arguments[0].schema) is not None):
        result["on"] = on
    off = vehicle_command(device, HVAC_ROLE, "off")
    if off is not None and not off.arguments:
        result["off"] = off
    return result


def build_hvac_remote_argument(
    schema: dict[str, Any],
    *,
    duration: int | None = None,
    temperature: float | None = None,
    temperature_unit: str = "C",
    defog: str | None = None,
    defaults: bool = False,
) -> dict[str, Any] | None:
    """Build one hvacRemote object limited to what the schema publishes; None when invalid."""
    parsed = parse_hvac_remote_schema(schema)
    if parsed is None:
        return None
    properties = parsed["properties"]
    value: dict[str, Any] = {}
    # Defaults fill only the fields this car publishes; explicit values must fit the schema.
    if duration is None and defaults and "ignitionDuration" in properties:
        duration = HVAC_DEFAULT_ARGUMENT["ignitionDuration"]
    if temperature is None and defaults and "temperature" in properties:
        temperature = HVAC_DEFAULT_ARGUMENT["temperature"]["value"]
        temperature_unit = HVAC_DEFAULT_ARGUMENT["temperature"]["unit"]
        if temperature_unit not in properties["temperature"]["properties"]["unit"]["enum"]:
            temperature = None
    if defog is None and defaults and "defog" in properties:
        defog = HVAC_DEFAULT_ARGUMENT["defog"]
    if duration is not None:
        if "ignitionDuration" not in properties:
            return None
        value["ignitionDuration"] = duration
    if temperature is not None:
        if "temperature" not in properties:
            return None
        number = properties["temperature"]["properties"]["value"]
        if number["type"] == "integer" and float(temperature).is_integer():
            temperature = int(temperature)
        value["temperature"] = {"value": temperature, "unit": temperature_unit}
    if defog is not None:
        if "defog" not in properties:
            return None
        value["defog"] = defog
    return value if valid_hvac_remote_argument(parsed, value) else None
