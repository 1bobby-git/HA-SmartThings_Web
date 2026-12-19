"""Regression tests for observed-only climate controls."""

from __future__ import annotations

import asyncio
from enum import Enum, IntFlag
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
)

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


if __name__ == "__main__":
    unittest.main()
