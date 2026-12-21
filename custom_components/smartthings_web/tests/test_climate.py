"""Regression tests for observed-only climate controls."""

from __future__ import annotations

import asyncio
from enum import Enum, IntFlag
import importlib.util
import json
from pathlib import Path
import sys
from types import ModuleType
import unittest


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = sys.modules.setdefault("smartthings_web", ModuleType("smartthings_web"))
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]
package.SmartThingsWebConfigEntry = object  # type: ignore[attr-defined]

homeassistant = sys.modules.setdefault("homeassistant", ModuleType("homeassistant"))
components = sys.modules.setdefault(
    "homeassistant.components", ModuleType("homeassistant.components")
)
climate_module = ModuleType("homeassistant.components.climate")


class ClimateEntity:
    """Minimal HA climate entity stub."""

    @property
    def min_temp(self) -> float:
        return 7.0

    @property
    def max_temp(self) -> float:
        return 35.0


class ClimateEntityFeature(IntFlag):
    """Minimal HA climate feature stub."""

    TARGET_TEMPERATURE = 1
    FAN_MODE = 8
    TURN_OFF = 128
    TURN_ON = 256


class HVACMode(str, Enum):
    """Minimal HA HVAC mode stub."""

    AUTO = "auto"
    COOL = "cool"
    DRY = "dry"
    FAN_ONLY = "fan_only"
    HEAT = "heat"
    OFF = "off"


climate_module.ClimateEntity = ClimateEntity  # type: ignore[attr-defined]
climate_module.ClimateEntityFeature = ClimateEntityFeature  # type: ignore[attr-defined]
climate_module.HVACMode = HVACMode  # type: ignore[attr-defined]
sys.modules["homeassistant.components.climate"] = climate_module

const_module = ModuleType("homeassistant.const")


class UnitOfTemperature:
    """Minimal temperature unit stub."""

    CELSIUS = "C"
    FAHRENHEIT = "F"


const_module.UnitOfTemperature = UnitOfTemperature  # type: ignore[attr-defined]
sys.modules["homeassistant.const"] = const_module

core_module = ModuleType("homeassistant.core")
core_module.HomeAssistant = object  # type: ignore[attr-defined]
sys.modules["homeassistant.core"] = core_module

exceptions_module = ModuleType("homeassistant.exceptions")
exceptions_module.HomeAssistantError = type("HomeAssistantError", (Exception,), {})
sys.modules["homeassistant.exceptions"] = exceptions_module

helpers = sys.modules.setdefault("homeassistant.helpers", ModuleType("homeassistant.helpers"))
entity_platform = ModuleType("homeassistant.helpers.entity_platform")
entity_platform.AddConfigEntryEntitiesCallback = object  # type: ignore[attr-defined]
sys.modules["homeassistant.helpers.entity_platform"] = entity_platform

entity_module = ModuleType("smartthings_web.entity")


class SmartThingsWebDeviceEntity:
    """Minimal integration entity base stub."""

    def __init__(self, runtime: object, device: object, *_args: object) -> None:
        self.runtime = runtime
        self.device_id = getattr(device, "device_id", None)
        self.bridge_device = device


entity_module.SmartThingsWebDeviceEntity = SmartThingsWebDeviceEntity  # type: ignore[attr-defined]
entity_module.device_info_for = lambda *_args, **_kwargs: {}  # type: ignore[attr-defined]
sys.modules["smartthings_web.entity"] = entity_module

from smartthings_web.climate import (  # noqa: E402
    SmartThingsWebClimate,
    _bridge_mode_for_hvac,
    _mode_control,
    _temperature_control,
)
from smartthings_web.bridge_client import BridgeClientError  # noqa: E402
from smartthings_web.models import (  # noqa: E402
    BridgeCommandArgument,
    BridgeCommandDescriptor,
    BridgeCommandOmission,
    BridgeControl,
    BridgeDevice,
    BridgeState,
    air_conditioner_binding,
    is_climate_device,
    sensor_state_owned_by_primary_domain,
    thermostat_binding,
)


def _climate_for_native_core() -> type:
    """Load the platform again the way a core with ``native_*`` members sees it."""
    climate_module.ClimateEntity = type(  # type: ignore[attr-defined]
        "NativeClimateEntity", (ClimateEntity,), {"native_temperature_unit": None}
    )
    try:
        spec = importlib.util.spec_from_file_location(
            "smartthings_web.climate_native_core", PACKAGE_ROOT / "climate.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        climate_module.ClimateEntity = ClimateEntity  # type: ignore[attr-defined]
    return module.SmartThingsWebClimate


# Loaded once here: other test modules replace the Home Assistant stubs later.
NativeApiClimate = _climate_for_native_core()

AC_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "air-conditioner-status.json").read_text(
        encoding="utf-8"
    )
)


class SmartThingsWebClimateTests(unittest.TestCase):
    """Expose and send only exact observed mode options."""

    def test_unobserved_current_mode_is_not_advertised_as_selectable(self) -> None:
        state = BridgeState(
            "main",
            "thermostatMode",
            "thermostatMode",
            "heat",
            None,
            "2026-08-25T00:00:00Z",
        )
        control = BridgeControl(
            "mode",
            "enumerated",
            "Mode",
            component="main",
            capability="thermostatMode",
            attribute="thermostatMode",
            commands=("setThermostatMode",),
            options=("off", "cool"),
        )
        device = BridgeDevice(
            "dev_001",
            "loc_001",
            None,
            "Thermostat",
            None,
            True,
            states={state.key: state},
            controls={control.control_id: control},
        )

        entity = SmartThingsWebClimate(object(), device)

        self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.COOL])
        self.assertNotIn(HVACMode.HEAT, entity.hvac_modes)

    def test_hvac_alias_maps_back_to_exact_observed_option(self) -> None:
        control = BridgeControl(
            "mode",
            "enumerated",
            "Mode",
            attribute="thermostatMode",
            options=("off", "eco"),
        )

        self.assertEqual(_bridge_mode_for_hvac(control, HVACMode.AUTO), "eco")

    def test_ambiguous_mode_controls_fail_closed(self) -> None:
        controls = [
            BridgeControl(
                f"mode_{index}",
                "enumerated",
                "Mode",
                attribute="thermostatMode",
                options=("off", "cool"),
            )
            for index in range(2)
        ]

        self.assertIsNone(_mode_control(controls))

    def test_temperature_control_follows_current_mode_without_guessing(self) -> None:
        cooling = BridgeControl(
            "cooling",
            "slider",
            "Cooling setpoint",
            attribute="coolingSetpoint",
            minimum=16,
            maximum=30,
        )
        heating = BridgeControl(
            "heating",
            "slider",
            "Heating setpoint",
            attribute="heatingSetpoint",
            minimum=5,
            maximum=30,
        )

        self.assertIs(_temperature_control([cooling, heating], HVACMode.COOL), cooling)
        self.assertIs(_temperature_control([cooling, heating], HVACMode.HEAT), heating)
        self.assertIsNone(_temperature_control([cooling, heating], HVACMode.AUTO))

        duplicate = BridgeControl(
            "cooling_duplicate",
            "slider",
            "Cooling setpoint 2",
            attribute="coolingSetpoint",
            minimum=16,
            maximum=30,
        )
        self.assertIsNone(
            _temperature_control([cooling, duplicate, heating], HVACMode.COOL)
        )


AC_UPDATED_AT = "2026-12-17T07:00:00Z"


def _alias(value: str) -> str:
    return "identifier_" + value.replace(".", "_").replace("-", "_")


def ac_device(
    name: str,
    *,
    catalog: bool = True,
    skip_commands: frozenset[str] = frozenset(),
    duplicate_commands: frozenset[str] = frozenset(),
    confirmation: str = "state",
    omissions: tuple[tuple[str, str], ...] = (),
    toggles: bool = True,
) -> BridgeDevice:
    """Build a Bridge device the way the Bridge publishes the fixture status.

    Components and capabilities are opaque aliases; only "main" keeps its
    semantic component role, as the Bridge identifier map does.
    """
    spec = AC_FIXTURE["devices"][name]
    states: dict[tuple[str, str, str], BridgeState] = {}
    commands: list[BridgeCommandDescriptor] = []
    controls: dict[str, BridgeControl] = {}
    for component, capabilities in spec["components"].items():
        component_alias = _alias(f"component_{component}")
        role = "main" if component == "main" else None
        for capability, attributes in capabilities.items():
            capability_alias = _alias(capability)
            for attribute, payload in attributes.items():
                state = BridgeState(
                    component_alias,
                    capability_alias,
                    attribute,
                    payload["value"],
                    payload.get("unit"),
                    AC_UPDATED_AT,
                    component_role=role,
                )
                states[state.key] = state
            if not catalog:
                continue
            for definition in AC_FIXTURE["commands"].get(capability, []):
                if definition["command"] in skip_commands:
                    continue
                descriptor = BridgeCommandDescriptor(
                    component_alias,
                    capability_alias,
                    1,
                    definition["command"],
                    tuple(
                        BridgeCommandArgument(argument["name"], True, False, argument["schema"])
                        for argument in definition["arguments"]
                    ),
                    "advanced",
                    confirmation if definition["arguments"] else "state",
                    definition["command"],
                    "capability",
                    component_role=role,
                )
                commands.append(descriptor)
                if definition["command"] in duplicate_commands:
                    commands.append(descriptor)
            switch = states.get((component_alias, capability_alias, "switch"))
            if toggles and catalog and switch is not None and switch.value in {"on", "off"}:
                control = BridgeControl(
                    f"advanced:{component_alias}:{capability_alias}:switch",
                    "toggle",
                    "on",
                    component=component_alias,
                    capability=capability_alias,
                    attribute="switch",
                    commands=("on", "off"),
                    transport="advanced",
                )
                controls[control.control_id] = control
    return BridgeDevice(
        f"dev_{name}",
        "loc_001",
        None,
        name,
        spec["device_type"],
        True,
        states=states,
        controls=controls,
        commands=tuple(commands),
        command_omissions=tuple(
            BridgeCommandOmission(
                _alias(f"component_{component}"), _alias(capability), command, "unsafe"
            )
            for component, capability, command in (
                (item[0], item[1].split(":")[0], item[1].split(":")[1]) for item in omissions
            )
        ),
    )


def state_of(device: BridgeDevice, component: str, attribute: str) -> BridgeState:
    return next(
        state
        for state in device.states.values()
        if state.component == _alias(f"component_{component}") and state.attribute == attribute
    )


class RecordingClient:
    """Record Bridge requests and apply the confirmed value like the Bridge push."""

    def __init__(self, device: BridgeDevice) -> None:
        self.device = device
        self.calls: list[dict[str, object]] = []
        self.error: Exception | None = None

    async def async_execute_command(self, **kwargs: object) -> None:
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        arguments = kwargs["arguments"]
        value = arguments[0] if arguments else kwargs["command"]
        key = (kwargs["component"], kwargs["capability"], kwargs["attribute"])
        if key in self.device.states:
            self.device.states[key].value = value


def ac_entity(device: BridgeDevice) -> tuple[SmartThingsWebClimate, RecordingClient]:
    client = RecordingClient(device)
    runtime = type("Runtime", (), {"client": client})()
    return SmartThingsWebClimate(runtime, device), client


class SmartThingsWebAirConditionerTests(unittest.TestCase):
    """airConditionerMode units (IR remote, Samsung CAC/RAC) become climate entities."""

    def test_ir_air_conditioner_exposes_modes_setpoint_fan_and_power(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, _client = ac_entity(device)

        self.assertIsNotNone(air_conditioner_binding(device))
        self.assertFalse(is_climate_device(device))
        self.assertTrue(entity.available)
        self.assertEqual(
            entity.hvac_modes,
            [HVACMode.OFF, HVACMode.AUTO, HVACMode.COOL, HVACMode.DRY,
             HVACMode.FAN_ONLY, HVACMode.HEAT],
        )
        self.assertEqual(entity.hvac_mode, HVACMode.OFF)
        self.assertEqual(entity.target_temperature, 26.0)
        self.assertIsNone(entity.current_temperature)
        self.assertEqual(entity.temperature_unit, UnitOfTemperature.CELSIUS)
        self.assertEqual((entity.min_temp, entity.max_temp, entity.target_temperature_step),
                         (16.0, 30.0, 1.0))
        self.assertEqual(entity.fan_modes, ["low", "medium", "high"])
        self.assertEqual(entity.fan_mode, "low")
        self.assertEqual(
            entity.supported_features,
            ClimateEntityFeature.TARGET_TEMPERATURE | ClimateEntityFeature.FAN_MODE
            | ClimateEntityFeature.TURN_ON | ClimateEntityFeature.TURN_OFF,
        )
        self.assertEqual(entity.extra_state_attributes["airConditionerMode"], "auto")
        self.assertEqual(entity.extra_state_attributes["supportedAcModes"],
                         ["auto", "cool", "dry", "fanOnly", "heat"])

    def test_fan_only_turns_the_unit_on_then_sends_the_exact_option(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, client = ac_entity(device)
        mode_state = state_of(device, "main", "airConditionerMode")
        switch_state = state_of(device, "main", "switch")

        asyncio.run(entity.async_set_hvac_mode(HVACMode.FAN_ONLY))

        self.assertEqual(len(client.calls), 2)
        power, mode = client.calls
        self.assertEqual(power["command"], "on")
        self.assertEqual(power["control_id"],
                         f"advanced:{switch_state.component}:{switch_state.capability}:switch")
        self.assertEqual(power["attribute"], "switch")
        self.assertNotIn("require_advanced", power)
        self.assertEqual(mode, {
            "target_type": "device",
            "target_id": "dev_ir_air_conditioner",
            "component": mode_state.component,
            "capability": mode_state.capability,
            "attribute": "airConditionerMode",
            "command": "setAirConditionerMode",
            "arguments": ["fanOnly"],
            "require_advanced": True,
            "confirm": True,
        })
        self.assertEqual(entity.hvac_mode, HVACMode.FAN_ONLY)

    def test_mode_change_while_on_sends_only_the_mode(self) -> None:
        device = ac_device("ir_air_conditioner")
        state_of(device, "main", "switch").value = "on"
        entity, client = ac_entity(device)

        self.assertEqual(entity.hvac_mode, HVACMode.AUTO)
        asyncio.run(entity.async_set_hvac_mode(HVACMode.COOL))

        self.assertEqual([call["command"] for call in client.calls], ["setAirConditionerMode"])
        self.assertEqual(client.calls[0]["arguments"], ["cool"])
        self.assertEqual(entity.hvac_mode, HVACMode.COOL)

    def test_off_and_turn_on_use_the_exact_power_toggle(self) -> None:
        device = ac_device("ir_air_conditioner")
        state_of(device, "main", "switch").value = "on"
        entity, client = ac_entity(device)

        asyncio.run(entity.async_set_hvac_mode(HVACMode.OFF))
        asyncio.run(entity.async_turn_on())
        asyncio.run(entity.async_turn_off())

        self.assertEqual([call["command"] for call in client.calls], ["off", "on", "off"])
        self.assertTrue(all(str(call["control_id"]).startswith("advanced:")
                            for call in client.calls))
        self.assertEqual(entity.hvac_mode, HVACMode.OFF)

    def test_temperature_uses_the_setpoint_descriptor_and_whole_degrees(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, client = ac_entity(device)
        setpoint = state_of(device, "main", "coolingSetpoint")

        asyncio.run(entity.async_set_temperature(temperature=24.0))

        self.assertEqual(client.calls, [{
            "target_type": "device",
            "target_id": "dev_ir_air_conditioner",
            "component": setpoint.component,
            "capability": setpoint.capability,
            "attribute": "coolingSetpoint",
            "command": "setCoolingSetpoint",
            "arguments": [24],
            "require_advanced": True,
            "confirm": True,
        }])
        self.assertIsInstance(client.calls[0]["arguments"][0], int)
        self.assertEqual(entity.target_temperature, 24.0)

    def test_temperature_with_mode_sets_the_mode_first(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, client = ac_entity(device)

        asyncio.run(entity.async_set_temperature(temperature=23, hvac_mode=HVACMode.COOL))

        self.assertEqual([call["command"] for call in client.calls],
                         ["on", "setAirConditionerMode", "setCoolingSetpoint"])
        self.assertEqual(client.calls[-1]["arguments"], [23])

    def test_out_of_range_temperature_is_rejected_before_dispatch(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, client = ac_entity(device)

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_temperature(temperature=31))
        self.assertEqual(client.calls, [])

    def test_fan_mode_sends_one_exact_supported_option(self) -> None:
        device = ac_device("ir_air_conditioner")
        entity, client = ac_entity(device)
        fan = state_of(device, "main", "fanMode")

        asyncio.run(entity.async_set_fan_mode("HIGH"))
        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_fan_mode("turbo"))

        self.assertEqual(len(client.calls), 1)
        self.assertEqual(client.calls[0]["command"], "setFanMode")
        self.assertEqual(client.calls[0]["attribute"], "fanMode")
        self.assertEqual(client.calls[0]["component"], fan.component)
        self.assertEqual(client.calls[0]["capability"], fan.capability)
        self.assertEqual(client.calls[0]["arguments"], ["high"])

    def test_samsung_cac_ignores_unmapped_modes_and_reads_its_range(self) -> None:
        device = ac_device("samsung_cac")
        entity, client = ac_entity(device)
        main_switch = state_of(device, "main", "switch")

        self.assertEqual(
            entity.hvac_modes,
            [HVACMode.OFF, HVACMode.AUTO, HVACMode.COOL, HVACMode.DRY,
             HVACMode.FAN_ONLY, HVACMode.HEAT],
        )
        self.assertEqual((entity.min_temp, entity.max_temp, entity.target_temperature_step),
                         (18.0, 30.0, 0.5))
        self.assertEqual(entity.current_temperature, 28.0)
        self.assertEqual(entity.fan_modes, ["auto", "low", "medium", "high"])

        asyncio.run(entity.async_set_hvac_mode(HVACMode.FAN_ONLY))
        asyncio.run(entity.async_set_temperature(temperature=22.5))

        self.assertEqual(client.calls[0]["control_id"],
                         f"advanced:{main_switch.component}:{main_switch.capability}:switch")
        self.assertEqual(client.calls[1]["arguments"], ["fan"])
        self.assertEqual(client.calls[2]["arguments"], [22.5])

    def test_samsung_cac_unmapped_current_mode_reads_as_unknown(self) -> None:
        device = ac_device("samsung_cac")
        state_of(device, "main", "switch").value = "on"
        state_of(device, "main", "airConditionerMode").value = "aIComfort"
        entity, _client = ac_entity(device)

        self.assertIsNone(entity.hvac_mode)

    def test_samsung_rac_binds_main_not_the_null_sub_unit(self) -> None:
        device = ac_device("samsung_rac")
        entity, client = ac_entity(device)
        mode_state = state_of(device, "main", "airConditionerMode")

        self.assertEqual(
            entity.hvac_modes,
            [HVACMode.OFF, HVACMode.COOL, HVACMode.DRY, HVACMode.FAN_ONLY,
             HVACMode.AUTO, HVACMode.HEAT],
        )
        self.assertEqual((entity.min_temp, entity.max_temp, entity.target_temperature_step),
                         (16.0, 30.0, 1.0))
        self.assertEqual(entity.current_temperature, 25.0)

        asyncio.run(entity.async_set_hvac_mode(HVACMode.FAN_ONLY))

        self.assertEqual(client.calls[-1]["component"], mode_state.component)
        self.assertEqual(client.calls[-1]["arguments"], ["wind"])

    def test_fahrenheit_setpoint_keeps_its_unit_and_default_range(self) -> None:
        device = ac_device("ir_air_conditioner")
        setpoint = state_of(device, "main", "coolingSetpoint")
        setpoint.value = 78
        setpoint.unit = "F"
        entity, _client = ac_entity(device)

        self.assertEqual(entity.temperature_unit, UnitOfTemperature.FAHRENHEIT)
        self.assertEqual((entity.min_temp, entity.max_temp), (60.0, 86.0))
        self.assertEqual(entity.target_temperature, 78.0)

    def test_without_any_power_command_off_is_not_offered_and_mode_is_sent_alone(self) -> None:
        device = ac_device(
            "ir_air_conditioner", toggles=False, skip_commands=frozenset({"on", "off"})
        )
        entity, client = ac_entity(device)

        self.assertNotIn(HVACMode.OFF, entity.hvac_modes)
        self.assertFalse(entity.supported_features & ClimateEntityFeature.TURN_ON)
        asyncio.run(entity.async_set_hvac_mode(HVACMode.HEAT))
        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_hvac_mode(HVACMode.OFF))

        self.assertEqual([call["command"] for call in client.calls], ["setAirConditionerMode"])

    def test_without_toggle_off_uses_the_switch_descriptors(self) -> None:
        """Cafe report: fan-only AC card listed auto/cool/dry/fan_only but no off."""
        device = ac_device("ir_air_conditioner", toggles=False)
        state_of(device, "main", "switch").value = "on"
        state_of(device, "main", "airConditionerMode").value = "fanOnly"
        entity, client = ac_entity(device)
        switch_state = state_of(device, "main", "switch")

        self.assertEqual(entity.hvac_modes[0], HVACMode.OFF)
        self.assertEqual(entity.hvac_mode, HVACMode.FAN_ONLY)
        self.assertTrue(entity.supported_features & ClimateEntityFeature.TURN_OFF)

        asyncio.run(entity.async_set_hvac_mode(HVACMode.OFF))
        self.assertEqual(client.calls[-1], {
            "target_type": "device",
            "target_id": "dev_ir_air_conditioner",
            "component": switch_state.component,
            "capability": switch_state.capability,
            "attribute": "switch",
            "command": "off",
            "arguments": [],
            "require_advanced": True,
            "confirm": True,
        })
        self.assertEqual(entity.hvac_mode, HVACMode.OFF)

        asyncio.run(entity.async_set_hvac_mode(HVACMode.COOL))
        self.assertEqual([call["command"] for call in client.calls],
                         ["off", "on", "setAirConditionerMode"])
        self.assertEqual(entity.hvac_mode, HVACMode.COOL)

    def test_unknown_switch_value_still_offers_off_through_descriptors(self) -> None:
        device = ac_device("ir_air_conditioner")
        state_of(device, "main", "switch").value = None
        device.controls.clear()
        entity, client = ac_entity(device)

        self.assertIn(HVACMode.OFF, entity.hvac_modes)
        self.assertEqual(entity.hvac_mode, HVACMode.AUTO)
        asyncio.run(entity.async_set_hvac_mode(HVACMode.DRY))
        self.assertEqual([call["command"] for call in client.calls],
                         ["on", "setAirConditionerMode"])

    def test_switch_descriptors_fail_closed_when_omitted_or_ambiguous(self) -> None:
        cases = {
            "off omitted": ac_device(
                "ir_air_conditioner", toggles=False, omissions=(("main", "switch:off"),)
            ),
            "on missing": ac_device(
                "ir_air_conditioner", toggles=False, skip_commands=frozenset({"on"})
            ),
            "off duplicated": ac_device(
                "ir_air_conditioner", toggles=False, duplicate_commands=frozenset({"off"})
            ),
        }
        for label, device in cases.items():
            with self.subTest(label):
                entity, _client = ac_entity(device)
                self.assertNotIn(HVACMode.OFF, entity.hvac_modes)
                self.assertFalse(entity.supported_features & ClimateEntityFeature.TURN_OFF)

    def test_missing_setpoint_descriptor_drops_only_target_temperature(self) -> None:
        device = ac_device("ir_air_conditioner", skip_commands=frozenset({"setCoolingSetpoint"}))
        entity, client = ac_entity(device)

        self.assertFalse(entity.supported_features & ClimateEntityFeature.TARGET_TEMPERATURE)
        self.assertIn(HVACMode.COOL, entity.hvac_modes)
        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_temperature(temperature=24))
        self.assertEqual(client.calls, [])

    def test_bindings_fail_closed_without_one_exact_state_confirmed_descriptor(self) -> None:
        cases = {
            "no catalog yet": ac_device("ir_air_conditioner", catalog=False),
            "mode command missing": ac_device(
                "ir_air_conditioner", skip_commands=frozenset({"setAirConditionerMode"})
            ),
            "mode command duplicated": ac_device(
                "ir_air_conditioner", duplicate_commands=frozenset({"setAirConditionerMode"})
            ),
            "receipt only": ac_device("ir_air_conditioner", confirmation="accepted_receipt"),
            "mode command omitted": ac_device(
                "ir_air_conditioner",
                omissions=(("main", "airConditionerMode:setAirConditionerMode"),),
            ),
        }
        for label, device in cases.items():
            with self.subTest(label):
                self.assertIsNone(air_conditioner_binding(device))
                entity, _client = ac_entity(device)
                self.assertFalse(entity.available)

    def test_thermostat_devices_keep_the_thermostat_path(self) -> None:
        device = ac_device("ir_air_conditioner")
        thermostat = BridgeState(
            _alias("component_main"), _alias("thermostatMode"), "thermostatMode",
            "heat", None, AC_UPDATED_AT, component_role="main",
        )
        device.states[thermostat.key] = thermostat

        self.assertIsNone(air_conditioner_binding(device))
        self.assertTrue(is_climate_device(device))

    def test_existing_setpoint_and_mode_sensors_are_kept(self) -> None:
        device = ac_device("ir_air_conditioner")

        for attribute in ("coolingSetpoint", "airConditionerMode"):
            with self.subTest(attribute):
                self.assertFalse(sensor_state_owned_by_primary_domain(
                    device, state_of(device, "main", attribute)
                ))

    def test_bridge_errors_become_home_assistant_errors(self) -> None:
        device = ac_device("ir_air_conditioner")
        state_of(device, "main", "switch").value = "on"
        entity, client = ac_entity(device)
        client.error = BridgeClientError("command_confirmation_timeout")

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_hvac_mode(HVACMode.DRY))

    def test_air_conditioners_never_bind_as_thermostats(self) -> None:
        for name in AC_FIXTURE["devices"]:
            with self.subTest(name):
                self.assertIsNone(thermostat_binding(ac_device(name)))


THERMOSTAT_ENUM = ("auto", "eco", "rush hour", "cool", "emergency heat", "heat", "off")
WEB_MODES = ("auto", "cool", "emergency heat", "heat", "off")


def thermostat_device(
    *,
    mode: object = "heat",
    supported: object = ("off", "heat"),
    enum: tuple[str, ...] | None = THERMOSTAT_ENUM,
    web_modes: tuple[str, ...] | None = WEB_MODES,
    skip_commands: frozenset[str] = frozenset(),
    duplicate_commands: frozenset[str] = frozenset(),
    omitted_commands: frozenset[str] = frozenset(),
    confirmation: str = "state",
    setpoints: dict[str, object] | None = None,
    setpoint_type: str = "number",
    role: str | None = "main",
    component: str = "main",
) -> BridgeDevice:
    """Build a heating thermostat (Uriel URC02 style) as the Bridge publishes it."""
    component_alias = _alias(f"component_{component}")
    mode_alias = _alias("thermostatMode")
    states: dict[tuple[str, str, str], BridgeState] = {}
    commands: list[BridgeCommandDescriptor] = []
    controls: dict[str, BridgeControl] = {}
    omissions: list[BridgeCommandOmission] = []

    def add_state(capability: str, attribute: str, value: object, unit: str | None = None) -> None:
        state = BridgeState(component_alias, _alias(capability), attribute, value, unit,
                            AC_UPDATED_AT, component_role=role)
        states[state.key] = state

    def add_command(capability: str, command: str, name: str, schema: dict[str, object]) -> None:
        if command in omitted_commands:
            omissions.append(BridgeCommandOmission(
                component_alias, _alias(capability), command, "schema_invalid"))
        if command in skip_commands:
            return
        descriptor = BridgeCommandDescriptor(
            component_alias, _alias(capability), 1, command,
            (BridgeCommandArgument(name, True, False, schema),),
            "advanced", confirmation, command, "capability", component_role=role,
        )
        commands.extend([descriptor] * (2 if command in duplicate_commands else 1))

    add_state("thermostatMode", "thermostatMode", mode)
    if supported is not None:
        add_state("thermostatMode", "supportedThermostatModes",
                  list(supported) if isinstance(supported, tuple) else supported)
    add_state("temperatureMeasurement", "temperature", 21.5, "C")
    mode_schema: dict[str, object] = {"type": "string"}
    if enum is not None:
        mode_schema["enum"] = list(enum)
    add_command("thermostatMode", "setThermostatMode", "mode", mode_schema)
    for attribute, value in (setpoints or {"heatingSetpoint": 23}).items():
        capability = f"thermostat{attribute[0].upper()}{attribute[1:]}"
        add_state(capability, attribute, value, "C")
        add_command(capability, f"set{attribute[0].upper()}{attribute[1:]}", "setpoint",
                    {"type": setpoint_type, "minimum": -460, "maximum": 10000})
    if web_modes is not None:
        controls["mode"] = BridgeControl(
            "mode", "enumerated", "Mode", component=component_alias, capability=mode_alias,
            attribute="thermostatMode", commands=("setOption",), options=web_modes,
        )
    return BridgeDevice(
        "dev_thermostat", "loc_001", None, "안방 온도조절기", "thermostat", True,
        states=states, controls=controls, commands=tuple(commands),
        command_omissions=tuple(omissions),
    )


class SmartThingsWebThermostatTests(unittest.TestCase):
    """thermostatMode units use the confirmed catalog command and their own modes (#126)."""

    def test_heating_thermostat_offers_only_its_supported_modes_and_power(self) -> None:
        entity, _client = ac_entity(thermostat_device())

        self.assertTrue(entity.available)
        self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.HEAT])
        self.assertEqual(entity.hvac_mode, HVACMode.HEAT)
        self.assertEqual(entity.current_temperature, 21.5)
        self.assertEqual(entity.target_temperature, 23.0)
        self.assertEqual(
            entity.supported_features,
            ClimateEntityFeature.TARGET_TEMPERATURE
            | ClimateEntityFeature.TURN_OFF | ClimateEntityFeature.TURN_ON,
        )

    def test_off_is_sent_through_advanced_and_confirmed(self) -> None:
        for method in ("async_turn_off", "async_set_hvac_mode"):
            with self.subTest(method):
                entity, client = ac_entity(thermostat_device())
                arguments = (HVACMode.OFF,) if method == "async_set_hvac_mode" else ()

                asyncio.run(getattr(entity, method)(*arguments))

                self.assertEqual(client.calls, [{
                    "target_type": "device",
                    "target_id": "dev_thermostat",
                    "component": _alias("component_main"),
                    "capability": _alias("thermostatMode"),
                    "attribute": "thermostatMode",
                    "command": "setThermostatMode",
                    "arguments": ["off"],
                    "require_advanced": True,
                    "confirm": True,
                }])
                self.assertEqual(entity.hvac_mode, HVACMode.OFF)

    def test_turn_on_uses_the_only_active_mode(self) -> None:
        entity, client = ac_entity(thermostat_device(mode="off"))

        asyncio.run(entity.async_turn_on())

        self.assertEqual([call["arguments"] for call in client.calls], [["heat"]])

    def test_turn_on_never_guesses_between_several_modes(self) -> None:
        entity, client = ac_entity(thermostat_device(supported=("off", "heat", "cool", "auto")))

        self.assertTrue(entity.supported_features & ClimateEntityFeature.TURN_OFF)
        self.assertFalse(entity.supported_features & ClimateEntityFeature.TURN_ON)
        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_turn_on())
        self.assertEqual(client.calls, [])

    def test_mode_the_thermostat_lacks_is_refused_before_dispatch(self) -> None:
        entity, client = ac_entity(thermostat_device())

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_hvac_mode(HVACMode.COOL))
        self.assertEqual(client.calls, [])

    def test_setpoint_uses_its_own_confirmed_command(self) -> None:
        for mode in ("heat", "off"):
            with self.subTest(mode):
                entity, client = ac_entity(thermostat_device(mode=mode))

                asyncio.run(entity.async_set_temperature(temperature=23.5))
                asyncio.run(entity.async_set_temperature(temperature=24.0))

                self.assertEqual([call["command"] for call in client.calls],
                                 ["setHeatingSetpoint"] * 2)
                self.assertEqual([call["arguments"] for call in client.calls], [[23.5], [24]])
                self.assertIsInstance(client.calls[1]["arguments"][0], int)
                self.assertTrue(all(call["require_advanced"] and call["confirm"]
                                    for call in client.calls))

    def test_integer_setpoint_rejects_a_fraction(self) -> None:
        entity, client = ac_entity(thermostat_device(setpoint_type="integer"))

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_temperature(temperature=23.5))
        self.assertEqual(client.calls, [])

    def test_two_setpoints_follow_the_mode_without_guessing(self) -> None:
        setpoints = {"heatingSetpoint": 20, "coolingSetpoint": 27}
        modes = ("off", "heat", "cool", "auto")
        for mode, command, target in (
            ("heat", "setHeatingSetpoint", 20.0), ("cool", "setCoolingSetpoint", 27.0),
        ):
            with self.subTest(mode):
                entity, client = ac_entity(
                    thermostat_device(mode=mode, supported=modes, setpoints=setpoints))
                self.assertEqual(entity.target_temperature, target)
                asyncio.run(entity.async_set_temperature(temperature=22))
                self.assertEqual([call["command"] for call in client.calls], [command])
        entity, client = ac_entity(
            thermostat_device(mode="auto", supported=modes, setpoints=setpoints))
        self.assertFalse(entity.supported_features & ClimateEntityFeature.TARGET_TEMPERATURE)
        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_set_temperature(temperature=22))
        self.assertEqual(client.calls, [])

    def test_an_always_empty_cooling_setpoint_does_not_hide_the_heating_one(self) -> None:
        entity, client = ac_entity(thermostat_device(
            mode="off", setpoints={"heatingSetpoint": 20, "coolingSetpoint": None}))

        self.assertTrue(entity.supported_features & ClimateEntityFeature.TARGET_TEMPERATURE)
        asyncio.run(entity.async_set_temperature(temperature=22))
        self.assertEqual([call["command"] for call in client.calls], ["setHeatingSetpoint"])

    def test_without_a_usable_command_the_web_control_sends_supported_options(self) -> None:
        cases = {
            "missing": thermostat_device(skip_commands=frozenset({"setThermostatMode"})),
            "duplicated": thermostat_device(duplicate_commands=frozenset({"setThermostatMode"})),
            "omitted": thermostat_device(omitted_commands=frozenset({"setThermostatMode"})),
            "receipt only": thermostat_device(confirmation="accepted_receipt"),
        }
        for label, device in cases.items():
            with self.subTest(label):
                entity, client = ac_entity(device)
                self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.HEAT])
                self.assertTrue(entity.supported_features & ClimateEntityFeature.TURN_OFF)

                asyncio.run(entity.async_turn_off())

                self.assertEqual(len(client.calls), 1)
                self.assertEqual(client.calls[0]["command"], "setOption")
                self.assertEqual(client.calls[0]["control_id"], "mode")
                self.assertEqual(client.calls[0]["arguments"], ["off"])
                self.assertNotIn("require_advanced", client.calls[0])

    def test_without_supported_modes_the_control_options_use_the_command(self) -> None:
        for supported in (None, (), "heat"):
            with self.subTest(supported=supported):
                entity, client = ac_entity(thermostat_device(supported=supported))
                self.assertEqual(entity.hvac_modes,
                                 [HVACMode.AUTO, HVACMode.COOL, HVACMode.HEAT, HVACMode.OFF])
                asyncio.run(entity.async_set_hvac_mode(HVACMode.OFF))
                self.assertEqual(client.calls[0]["command"], "setThermostatMode")

    def test_without_supported_modes_and_command_nothing_changes(self) -> None:
        entity, client = ac_entity(thermostat_device(
            supported=None, skip_commands=frozenset({"setThermostatMode"}),
            web_modes=("off", "eco")))

        self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.AUTO])
        asyncio.run(entity.async_set_hvac_mode(HVACMode.AUTO))
        self.assertEqual(client.calls[0]["command"], "setOption")
        self.assertEqual(client.calls[0]["arguments"], ["eco"])

    def test_values_are_sent_verbatim_and_the_plain_one_wins(self) -> None:
        entity, client = ac_entity(thermostat_device(
            mode="emergency heat", supported=("off", "emergency heat", "eco", "auto")))

        self.assertEqual(entity.hvac_mode, HVACMode.HEAT)
        self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.HEAT, HVACMode.AUTO])
        asyncio.run(entity.async_set_hvac_mode(HVACMode.HEAT))
        asyncio.run(entity.async_set_hvac_mode(HVACMode.AUTO))
        self.assertEqual([call["arguments"] for call in client.calls],
                         [["emergency heat"], ["auto"]])

    def test_supported_value_outside_the_command_schema_is_not_offered(self) -> None:
        entity, _client = ac_entity(thermostat_device(
            supported=("off", "heat", "dry"), enum=("off", "heat")))

        self.assertEqual(entity.hvac_modes, [HVACMode.OFF, HVACMode.HEAT])

    def test_main_component_is_bound_and_zones_are_never_mixed(self) -> None:
        device = thermostat_device(setpoints={"heatingSetpoint": 23})
        zone = thermostat_device(mode="off", role=None, component="zone2",
                                 setpoints={"heatingSetpoint": 18, "coolingSetpoint": 30})
        device.states = {**zone.states, **device.states}
        device.commands = (*zone.commands, *device.commands)
        entity, client = ac_entity(device)

        self.assertEqual(entity.hvac_mode, HVACMode.HEAT)
        self.assertEqual(entity.target_temperature, 23.0)
        asyncio.run(entity.async_turn_off())
        asyncio.run(entity.async_set_temperature(temperature=22))
        self.assertEqual({call["component"] for call in client.calls}, {_alias("component_main")})
        self.assertEqual([call["command"] for call in client.calls],
                         ["setThermostatMode", "setHeatingSetpoint"])

    def test_bridge_errors_become_home_assistant_errors(self) -> None:
        entity, client = ac_entity(thermostat_device())
        client.error = BridgeClientError("command_execution_failed")

        with self.assertRaises(exceptions_module.HomeAssistantError):
            asyncio.run(entity.async_turn_off())


class SmartThingsWebClimateTemperatureApiTests(unittest.TestCase):
    """Exactly one set of temperature members exists, whichever the core reads (#128)."""

    OLD = {"temperature_unit", "current_temperature", "target_temperature"}
    NATIVE = {f"native_{name}" for name in OLD}

    def _members(self, entity_type: type) -> set[str]:
        return {name for name in vars(entity_type)
                if name.removeprefix("_attr_") in self.OLD | self.NATIVE}

    def test_new_core_gets_only_native_members(self) -> None:
        self.assertEqual(self._members(NativeApiClimate), self.NATIVE)
        entity = NativeApiClimate(type("Runtime", (), {"client": None})(), thermostat_device())
        self.assertEqual(entity.native_temperature_unit, UnitOfTemperature.CELSIUS)
        self.assertEqual(entity.native_current_temperature, 21.5)
        self.assertEqual(entity.native_target_temperature, 23.0)

    def test_older_core_gets_only_the_previous_members(self) -> None:
        self.assertEqual(self._members(SmartThingsWebClimate), self.OLD)


if __name__ == "__main__":
    unittest.main()
