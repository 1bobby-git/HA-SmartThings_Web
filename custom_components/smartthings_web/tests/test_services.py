"""Tests for SmartThings Web domain services."""

from __future__ import annotations

import inspect
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import AsyncMock

import voluptuous as vol


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = ModuleType("smartthings_web")
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]
sys.modules.setdefault("smartthings_web", package)

homeassistant = ModuleType("homeassistant")
sys.modules.setdefault("homeassistant", homeassistant)
core = ModuleType("homeassistant.core")
core.HomeAssistant = object  # type: ignore[attr-defined]
core.ServiceCall = object  # type: ignore[attr-defined]
core.SupportsResponse = SimpleNamespace(ONLY="only", NONE="none")  # type: ignore[attr-defined]
sys.modules["homeassistant.core"] = core
exceptions = ModuleType("homeassistant.exceptions")
exceptions.HomeAssistantError = type("HomeAssistantError", (Exception,), {})
sys.modules["homeassistant.exceptions"] = exceptions
helpers = ModuleType("homeassistant.helpers")
sys.modules["homeassistant.helpers"] = helpers
device_registry = ModuleType("homeassistant.helpers.device_registry")
device_registry.async_get = lambda _hass: SimpleNamespace(async_get=lambda _id: None)  # type: ignore[attr-defined]
sys.modules["homeassistant.helpers.device_registry"] = device_registry

from smartthings_web.services import (  # noqa: E402
    EXECUTE_COMMAND_SCHEMA,
    LIST_COMMANDS_SCHEMA,
    SPEAK_SCHEMA,
    VEHICLE_HVAC_START_SCHEMA,
    async_handle_execute_command,
    async_handle_list_commands,
    async_handle_reconnect_realtime,
    async_handle_reload_inventory,
    async_handle_refresh_device,
    async_handle_speak,
    async_handle_vehicle_hvac_start,
    async_setup_services,
)

from smartthings_web.models import BridgeCommandArgument, BridgeCommandDescriptor, BridgeDevice  # noqa: E402


def _catalog(*commands: BridgeCommandDescriptor, omissions: dict[str, int] | None = None) -> object:
    return SimpleNamespace(
        device_id="dev_001",
        commands=tuple(commands),
        omissions=omissions or {},
    )


def _descriptor(
    *,
    component: str = "main",
    capability: str = "switch",
    capability_role: str | None = None,
    command: str = "on",
    arguments: tuple[BridgeCommandArgument, ...] = (),
) -> BridgeCommandDescriptor:
    return BridgeCommandDescriptor(
        component=component,
        component_role="main",
        capability=capability,
        capability_role=capability_role,
        capability_version=1,
        command=command,
        arguments=arguments,
        transport="advanced",
        confirmation="accepted_receipt",
        label=command,
        label_source="capability",
    )


def _phrase_argument() -> BridgeCommandArgument:
    return BridgeCommandArgument(
        name="phrase",
        required=True,
        sensitive=False,
        schema={"type": "string"},
    )


class _FakeDeviceRegistry:
    def __init__(self, *devices: object) -> None:
        self._devices = {getattr(device, "id"): device for device in devices}

    def async_get(self, device_id: str) -> object | None:
        return self._devices.get(device_id)


def _set_device_registry(registry: _FakeDeviceRegistry) -> None:
    sys.modules["homeassistant.helpers.device_registry"].async_get = lambda _hass: registry  # type: ignore[attr-defined]


class SmartThingsWebServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_setup_registers_each_missing_service_independently(self) -> None:
        registered: list[str] = []
        services = SimpleNamespace(
            has_service=lambda _domain, service: service == "execute_command",
            async_register=lambda _domain, service, _handler, schema, **_kwargs: registered.append(
                service
            ),
        )

        await async_setup_services(SimpleNamespace(services=services))

        self.assertEqual(
            registered,
            [
                "get_device_history",
                "get_device_preferences",
                "set_device_preference",
                "get_location_info",
                "list_installed_apps",
                "list_commands",
                "speak",
                "vehicle_hvac_start",
                "reload_inventory",
                "refresh_device",
                "reconnect_realtime",
            ],
        )

    async def test_list_commands_registers_response_support(self) -> None:
        registrations: dict[str, dict[str, object]] = {}
        services = SimpleNamespace(
            has_service=lambda _domain, _service: False,
            async_register=lambda _domain, service, _handler, schema, **kwargs: registrations.__setitem__(
                service, {"schema": schema, **kwargs}
            ),
        )

        await async_setup_services(SimpleNamespace(services=services))

        self.assertEqual(registrations["list_commands"]["supports_response"], "only")
        self.assertEqual(registrations["get_device_history"]["supports_response"], "only")
        self.assertEqual(registrations["get_device_preferences"]["supports_response"], "only")

    async def test_device_history_and_preferences_return_bridge_reads(self) -> None:
        registrations: dict[str, object] = {}
        services = SimpleNamespace(
            has_service=lambda _domain, _service: False,
            async_register=lambda _domain, service, handler, schema, **_kwargs: registrations.__setitem__(
                service, (handler, schema)
            ),
        )
        events = [{"time": "2026-12-19T00:00:00.000Z", "attribute": "switch", "value": "on"}]
        client = SimpleNamespace(
            async_get_device_history=AsyncMock(return_value=events),
            async_get_device_preferences=AsyncMock(return_value=[{"name": "mode", "value": "fast"}]),
        )
        runtime = SimpleNamespace(client=client, inventory=SimpleNamespace(devices={"dev_001": object()}))
        hass = SimpleNamespace(
            services=services,
            config_entries=SimpleNamespace(async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]),
        )
        await async_setup_services(hass)
        handler, schema = registrations["get_device_history"]
        result = await handler(SimpleNamespace(data=schema({"device_id": "dev_001", "limit": 5})))
        self.assertEqual(result, {"device_id": "dev_001", "events": events})
        client.async_get_device_history.assert_awaited_once_with("dev_001", 5)
        handler, schema = registrations["get_device_preferences"]
        result = await handler(SimpleNamespace(data=schema({"device_id": "dev_001"})))
        self.assertEqual(result["preferences"], [{"name": "mode", "value": "fast"}])
        with self.assertRaises(Exception):
            registrations["get_device_history"][1]({"device_id": "dev_001", "limit": 50})

    async def test_set_device_preference_sends_one_preference_command(self) -> None:
        registrations: dict[str, object] = {}
        services = SimpleNamespace(
            has_service=lambda _domain, _service: False,
            async_register=lambda _domain, service, handler, schema, **_kwargs: registrations.__setitem__(
                service, (handler, schema)
            ),
        )
        client = SimpleNamespace(async_execute_command=AsyncMock())
        runtime = SimpleNamespace(client=client, inventory=SimpleNamespace(devices={"dev_001": object()}))
        hass = SimpleNamespace(
            services=services,
            config_entries=SimpleNamespace(async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]),
        )
        await async_setup_services(hass)
        handler, schema = registrations["set_device_preference"]
        await handler(SimpleNamespace(data=schema({"device_id": "dev_001", "name": "onOffReports", "value": 600.0})))
        client.async_execute_command.assert_awaited_once_with(
            target_type="preference", target_id="dev_001", command="set", arguments=["onOffReports", 600]
        )
        for bad in ({"device_id": "dev_001", "name": "a b", "value": 1},
                    {"device_id": "dev_001", "name": "x", "value": {"nested": 1}}):
            with self.assertRaises(Exception):
                schema(bad)

    async def test_location_info_and_installed_apps_cover_each_location_once(self) -> None:
        registrations: dict[str, object] = {}
        services = SimpleNamespace(
            has_service=lambda _domain, _service: False,
            async_register=lambda _domain, service, handler, schema, **kwargs: registrations.__setitem__(
                service, (handler, kwargs)
            ),
        )
        client = SimpleNamespace(
            async_get_location_info=AsyncMock(return_value={"name": "Home", "timeZoneId": "Asia/Seoul"}),
            async_list_installed_apps=AsyncMock(return_value=([{"displayName": "Weather"}], False)),
        )
        runtime = SimpleNamespace(client=client, location_id="loc_001")
        hass = SimpleNamespace(
            services=services,
            config_entries=SimpleNamespace(async_entries=lambda _domain: [
                SimpleNamespace(runtime_data=runtime), SimpleNamespace(runtime_data=runtime)]),
        )
        await async_setup_services(hass)
        handler, kwargs = registrations["get_location_info"]
        self.assertEqual(kwargs["supports_response"], "only")
        self.assertEqual(await handler(SimpleNamespace(data={})), {"locations": [
            {"location_id": "loc_001", "name": "Home", "timeZoneId": "Asia/Seoul"}]})
        handler, _kwargs = registrations["list_installed_apps"]
        self.assertEqual(await handler(SimpleNamespace(data={})), {"locations": [
            {"location_id": "loc_001", "installed_apps": [{"displayName": "Weather"}], "truncated": False}]})
        client.async_get_location_info.assert_awaited_once_with("loc_001")

    async def test_setup_registers_awaitable_service_handlers_with_response_dicts(self) -> None:
        registrations: dict[str, object] = {}
        services = SimpleNamespace(
            has_service=lambda _domain, _service: False,
            async_register=lambda _domain, service, handler, schema, **_kwargs: registrations.__setitem__(
                service, handler
            ),
        )
        client = SimpleNamespace(
            async_list_commands=AsyncMock(return_value=_catalog(_descriptor(command="on")))
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            services=services,
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            ),
        )

        await async_setup_services(hass)

        for service, handler in registrations.items():
            with self.subTest(service=service):
                self.assertTrue(inspect.iscoroutinefunction(handler))
        result = await registrations["list_commands"](
            SimpleNamespace(data=LIST_COMMANDS_SCHEMA({"device_id": "dev_001"}))
        )

        self.assertIsInstance(result, dict)
        self.assertEqual(result["device_id"], "dev_001")

    async def test_execute_command_routes_direct_alias_as_advanced_command(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        entry = SimpleNamespace(runtime_data=runtime)
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(async_entries=lambda _domain: [entry])
        )
        data = EXECUTE_COMMAND_SCHEMA(
            {
                "device_id": "dev_001",
                "component": "main",
                "capability": "switch",
                "command": "on",
                "arguments": [],
                "confirm": False,
                "timeout": 25,
            }
        )

        await async_handle_execute_command(hass, SimpleNamespace(data=data))

        client.async_execute_command.assert_awaited_once_with(
            target_type="device",
            target_id="dev_001",
            component="main",
            capability="switch",
            command="on",
            arguments=[],
            require_advanced=True,
            confirm=False,
            timeout=25,
        )

    async def test_execute_command_resolves_ha_device_registry_id(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        entry = SimpleNamespace(runtime_data=runtime)
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(async_entries=lambda _domain: [entry])
        )
        _set_device_registry(_FakeDeviceRegistry(
            SimpleNamespace(
                id="registry-device-id",
                identifiers={("smartthings_web", "dev_001")},
            )
        ))

        await async_handle_execute_command(
            hass,
            SimpleNamespace(
                data=EXECUTE_COMMAND_SCHEMA(
                    {
                        "device_id": "registry-device-id",
                        "component": "main",
                        "capability": "switch",
                        "command": "on",
                    }
                )
            ),
        )

        client.async_execute_command.assert_awaited_once_with(
            target_type="device",
            target_id="dev_001",
            component="main",
            capability="switch",
            command="on",
            arguments=[],
            require_advanced=True,
            confirm=True,
            timeout=30,
        )

    async def test_execute_command_rejects_unknown_device_without_broadcasting(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [
                    SimpleNamespace(
                        runtime_data=SimpleNamespace(
                            client=client,
                            inventory=SimpleNamespace(devices={}),
                        )
                    )
                ]
            )
        )

        with self.assertRaisesRegex(Exception, "device_not_found"):
            await async_handle_execute_command(
                hass,
                SimpleNamespace(
                    data=EXECUTE_COMMAND_SCHEMA(
                        {
                            "device_id": "dev_999",
                            "component": "main",
                            "capability": "switch",
                            "command": "on",
                        }
                    )
                ),
            )
        client.async_execute_command.assert_not_awaited()

    async def test_device_registry_resolution_rejects_foreign_and_ambiguous_targets(self) -> None:
        runtime = SimpleNamespace(
            client=SimpleNamespace(async_execute_command=AsyncMock()),
            inventory=SimpleNamespace(devices={"dev_001": object(), "dev_002": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        for registry_device, error in (
            (
                SimpleNamespace(
                    id="foreign-device",
                    identifiers={("other", "dev_001")},
                ),
                "device_not_found",
            ),
            (
                SimpleNamespace(
                    id="ambiguous-device",
                    identifiers={
                        ("smartthings_web", "dev_001"),
                        ("smartthings_web", "dev_002"),
                    },
                ),
                "device_ambiguous",
            ),
        ):
            with self.subTest(error=error):
                _set_device_registry(_FakeDeviceRegistry(registry_device))
                with self.assertRaisesRegex(Exception, error):
                    await async_handle_execute_command(
                        hass,
                        SimpleNamespace(
                            data=EXECUTE_COMMAND_SCHEMA(
                                {
                                    "device_id": registry_device.id,
                                    "component": "main",
                                    "capability": "switch",
                                    "command": "on",
                                }
                            )
                        ),
                    )

    def test_service_schemas_reject_unknown_fields_and_invalid_values(self) -> None:
        for payload in (
            {
                "device_id": "dev_001",
                "component": "main",
                "capability": "switch",
                "command": "on",
                "cookie": "secret",
            },
            {
                "device_id": "../raw-device-id",
                "component": "main",
                "capability": "switch",
                "command": "on",
            },
        ):
            with self.subTest(payload=payload), self.assertRaises(vol.Invalid):
                EXECUTE_COMMAND_SCHEMA(payload)
        with self.assertRaises(vol.Invalid):
            LIST_COMMANDS_SCHEMA({"device_id": "dev_001", "extra": True})
        with self.assertRaises(vol.Invalid):
            LIST_COMMANDS_SCHEMA({"device_id": "dev_001", "component": "../raw"})
        with self.assertRaises(vol.Invalid):
            SPEAK_SCHEMA({"device_id": "dev_001", "phrase": "bad\u0000text"})
        with self.assertRaises(vol.Invalid):
            SPEAK_SCHEMA({"device_id": "dev_001", "phrase": ""})
        with self.assertRaises(vol.Invalid):
            EXECUTE_COMMAND_SCHEMA(
                {
                    "device_id": "dev_001",
                    "component": "main",
                    "capability": "switch",
                    "command": "on",
                    "arguments": ["x" * 9000],
                }
            )
        deep: object = "leaf"
        for _ in range(18):
            deep = [deep]
        with self.assertRaises(vol.Invalid):
            EXECUTE_COMMAND_SCHEMA(
                {
                    "device_id": "dev_001",
                    "component": "main",
                    "capability": "switch",
                    "command": "on",
                    "arguments": [deep],
                }
            )

    async def test_maintenance_services_use_the_local_client_only(self) -> None:
        client = SimpleNamespace(
            async_reload_inventory=AsyncMock(),
            async_reconnect_realtime=AsyncMock(),
            async_execute_command=AsyncMock(),
        )
        entry = SimpleNamespace(
            runtime_data=SimpleNamespace(
                client=client,
                inventory=SimpleNamespace(
                    devices={
                        "dev_001": SimpleNamespace(
                            controls={
                                "identifier_refresh_control": SimpleNamespace(
                                    control_id="identifier_refresh_control",
                                    component="identifier_main",
                                    capability="identifier_refresh",
                                    command="refresh",
                                    commands=("refresh",),
                                    label="Refresh",
                                )
                            }
                        )
                    }
                ),
            )
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(async_entries=lambda _domain: [entry])
        )

        await async_handle_reload_inventory(hass, SimpleNamespace(data={}))
        await async_handle_reconnect_realtime(hass, SimpleNamespace(data={}))
        await async_handle_refresh_device(
            hass, SimpleNamespace(data={"device_id": "dev_001"})
        )

        client.async_reload_inventory.assert_awaited_once()
        client.async_reconnect_realtime.assert_awaited_once()
        client.async_execute_command.assert_awaited_once_with(
            target_type="device",
            target_id="dev_001",
            component="identifier_main",
            capability="identifier_refresh",
            command="refresh",
            arguments=[],
            control_id="identifier_refresh_control",
            control_label="Refresh",
            confirm=False,
            timeout=30,
        )

    async def test_list_commands_returns_sanitized_catalog_for_read_only_clients(self) -> None:
        descriptor = _descriptor(arguments=(_phrase_argument(),))
        client = SimpleNamespace(async_list_commands=AsyncMock(return_value=_catalog(descriptor, omissions={"schema_invalid": 1})))
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        result = await async_handle_list_commands(
            hass, SimpleNamespace(data=LIST_COMMANDS_SCHEMA({"device_id": "dev_001"}))
        )

        self.assertEqual(result["device_id"], "dev_001")
        self.assertEqual(result["omissions"], {"schema_invalid": 1})
        self.assertEqual(result["commands"][0]["arguments"][0]["name"], "phrase")
        client.async_list_commands.assert_awaited_once_with("dev_001")

    async def test_list_commands_filters_descriptors_and_keeps_aggregate_omissions(self) -> None:
        switch = _descriptor(component="main", capability="switch", command="on")
        audio = _descriptor(
            component="main",
            capability="speechSynthesis",
            command="speak",
            arguments=(_phrase_argument(),),
        )
        secondary = _descriptor(
            component="switch2",
            capability="switch",
            command="off",
        )
        client = SimpleNamespace(
            async_list_commands=AsyncMock(
                return_value=_catalog(
                    switch,
                    audio,
                    secondary,
                    omissions={"dangerous_command": 2},
                )
            )
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        result = await async_handle_list_commands(
            hass,
            SimpleNamespace(
                data=LIST_COMMANDS_SCHEMA(
                    {"device_id": "dev_001", "component": "main", "capability": "switch"}
                )
            ),
        )

        self.assertEqual(
            [(item["component"], item["capability"], item["command"]) for item in result["commands"]],
            [("main", "switch", "on")],
        )
        self.assertEqual(result["omissions"], {"dangerous_command": 2})

    async def test_list_commands_filter_returns_empty_commands_for_no_matches(self) -> None:
        client = SimpleNamespace(
            async_list_commands=AsyncMock(
                return_value=_catalog(
                    _descriptor(component="main", capability="switch", command="on"),
                    omissions={"schema_invalid": 1},
                )
            )
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        result = await async_handle_list_commands(
            hass,
            SimpleNamespace(
                data=LIST_COMMANDS_SCHEMA(
                    {"device_id": "dev_001", "capability": "speechSynthesis"}
                )
            ),
        )

        self.assertEqual(result["commands"], [])
        self.assertEqual(result["omissions"], {"schema_invalid": 1})

    async def test_list_commands_resolves_ha_registry_device_id(self) -> None:
        client = SimpleNamespace(
            async_list_commands=AsyncMock(
                return_value=_catalog(_descriptor(component="main", capability="switch"))
            )
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )
        _set_device_registry(
            _FakeDeviceRegistry(
                SimpleNamespace(
                    id="registry-device-id",
                    identifiers={("smartthings_web", "dev_001")},
                )
            )
        )

        result = await async_handle_list_commands(
            hass,
            SimpleNamespace(
                data=LIST_COMMANDS_SCHEMA({"device_id": "registry-device-id"})
            ),
        )

        self.assertEqual(result["device_id"], "dev_001")
        client.async_list_commands.assert_awaited_once_with("dev_001")

    async def test_speak_routes_unique_speech_synthesis_descriptor_without_confirmation(self) -> None:
        speech = _descriptor(
            capability="speechSynthesis",
            command="speak",
            arguments=(_phrase_argument(),),
        )
        client = SimpleNamespace(
            async_list_commands=AsyncMock(return_value=_catalog(speech)),
            async_execute_command=AsyncMock(),
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        await async_handle_speak(
            hass,
            SimpleNamespace(
                data=SPEAK_SCHEMA({"device_id": "dev_001", "phrase": "안녕하세요"})
            ),
        )

        client.async_execute_command.assert_awaited_once_with(
            target_type="device",
            target_id="dev_001",
            component="main",
            capability="speechSynthesis",
            command="speak",
            arguments=["안녕하세요"],
            require_advanced=True,
            confirm=False,
            timeout=30,
        )

    def _vehicle_hass(self, *descriptors: BridgeCommandDescriptor):
        client = SimpleNamespace(async_execute_command=AsyncMock())
        car = BridgeDevice(device_id="dev_car", location_id="loc_001", room_id=None, name="Car",
                           device_type=None, online=True, commands=descriptors)
        runtime = SimpleNamespace(client=client, inventory=SimpleNamespace(devices={"dev_car": car}))
        hass = SimpleNamespace(config_entries=SimpleNamespace(
            async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]))
        return hass, client

    def _hvac_on(self) -> BridgeCommandDescriptor:
        return _descriptor(
            component="identifier_main", capability="identifier_hvac",
            capability_role="vehiclehvacremoteswitch", command="on",
            arguments=(BridgeCommandArgument(name="hvacRemote", required=True, sensitive=False, schema={
                "type": "object", "required": [], "additionalProperties": False,
                "properties": {
                    "ignitionDuration": {"type": "integer", "minimum": 0, "maximum": 100},
                    "temperature": {"type": "object", "required": ["value", "unit"],
                                    "additionalProperties": False, "properties": {
                                        "value": {"type": "number", "minimum": -460, "maximum": 10000},
                                        "unit": {"type": "string", "enum": ["F", "C"]}}},
                    "defog": {"type": "string", "enum": ["on", "off"]},
                }}),),
        )

    async def test_vehicle_hvac_start_sends_only_given_fields_receipt_only(self) -> None:
        hass, client = self._vehicle_hass(self._hvac_on())
        await async_handle_vehicle_hvac_start(hass, SimpleNamespace(data=VEHICLE_HVAC_START_SCHEMA(
            {"device_id": "dev_car", "temperature": 23, "defog": "on"})))
        client.async_execute_command.assert_awaited_once_with(
            target_type="device", target_id="dev_car", component="identifier_main",
            capability="identifier_hvac", command="on",
            arguments=[{"temperature": {"value": 23.0, "unit": "C"}, "defog": "on"}],
            require_advanced=True, confirm=False, timeout=60,
        )

    async def test_vehicle_hvac_start_needs_a_published_command(self) -> None:
        hass, client = self._vehicle_hass(_descriptor(capability_role="vehicleengine", command="startEngine"))
        with self.assertRaisesRegex(Exception, "command_control_not_found"):
            await async_handle_vehicle_hvac_start(hass, SimpleNamespace(data=VEHICLE_HVAC_START_SCHEMA(
                {"device_id": "dev_car"})))
        client.async_execute_command.assert_not_awaited()

    def test_vehicle_hvac_start_schema_bounds(self) -> None:
        for payload in ({"device_id": "dev_car", "duration": 101}, {"device_id": "dev_car", "defog": "auto"},
                        {"device_id": "dev_car", "temperature_unit": "K"}, {"device_id": "dev_car", "extra": 1}):
            with self.subTest(payload=payload), self.assertRaises(vol.Invalid):
                VEHICLE_HVAC_START_SCHEMA(payload)

    async def test_speak_routes_aliased_speech_synthesis_descriptor_by_safe_role(self) -> None:
        speech = _descriptor(
            component="identifier_component_main",
            capability="identifier_74292182f118",
            capability_role="speechsynthesis",
            command="speak",
            arguments=(_phrase_argument(),),
        )
        client = SimpleNamespace(
            async_list_commands=AsyncMock(return_value=_catalog(speech)),
            async_execute_command=AsyncMock(),
        )
        runtime = SimpleNamespace(
            client=client,
            inventory=SimpleNamespace(devices={"dev_001": object()}),
        )
        hass = SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

        await async_handle_speak(
            hass,
            SimpleNamespace(data=SPEAK_SCHEMA({"device_id": "dev_001", "phrase": "hello"})),
        )

        client.async_execute_command.assert_awaited_once_with(
            target_type="device",
            target_id="dev_001",
            component="identifier_component_main",
            capability="identifier_74292182f118",
            command="speak",
            arguments=["hello"],
            require_advanced=True,
            confirm=False,
            timeout=30,
        )

    async def test_speak_rejects_missing_or_ambiguous_speech_descriptors(self) -> None:
        valid_speech = _descriptor(
            capability="speechSynthesis",
            command="speak",
            arguments=(_phrase_argument(),),
        )
        for commands, error in (
            ((), "command_control_not_found"),
            ((valid_speech, valid_speech), "command_control_ambiguous"),
            (
                (
                    _descriptor(
                        capability="speechSynthesis",
                        command="speak",
                        arguments=(),
                    ),
                ),
                "invalid_arguments",
            ),
        ):
            with self.subTest(error=error):
                client = SimpleNamespace(
                    async_list_commands=AsyncMock(return_value=_catalog(*commands)),
                    async_execute_command=AsyncMock(),
                )
                runtime = SimpleNamespace(
                    client=client,
                    inventory=SimpleNamespace(devices={"dev_001": object()}),
                )
                hass = SimpleNamespace(
                    config_entries=SimpleNamespace(
                        async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
                    )
                )
                with self.assertRaisesRegex(Exception, error):
                    await async_handle_speak(
                        hass,
                        SimpleNamespace(
                            data=SPEAK_SCHEMA(
                                {"device_id": "dev_001", "phrase": "hello"}
                            )
                        ),
                    )
                client.async_execute_command.assert_not_awaited()


class SmartThingsWebServiceAuditTests(unittest.IsolatedAsyncioTestCase):
    """Regression tests from the 1.8.84 service audit."""

    def _hass(self, device: object, client: object):
        runtime = SimpleNamespace(client=client, inventory=SimpleNamespace(devices={"dev_001": device}))
        return SimpleNamespace(
            config_entries=SimpleNamespace(
                async_entries=lambda _domain: [SimpleNamespace(runtime_data=runtime)]
            )
        )

    def test_timeouts_must_be_whole_seconds_in_range(self) -> None:
        base = {"device_id": "dev_001", "phrase": "hi"}
        for value in (0, 121, True, 1.5, "30", float("inf")):
            with self.subTest(value=value), self.assertRaises(vol.Invalid):
                SPEAK_SCHEMA({**base, "timeout": value})
        self.assertEqual(SPEAK_SCHEMA({**base, "timeout": 45.0})["timeout"], 45)
        self.assertIsInstance(SPEAK_SCHEMA({**base, "timeout": 45.0})["timeout"], int)
        command = {"device_id": "dev_001", "capability": "switch", "command": "on"}
        with self.assertRaises(vol.Invalid):
            EXECUTE_COMMAND_SCHEMA({**command, "timeout": 0})
        with self.assertRaises(vol.Invalid):
            VEHICLE_HVAC_START_SCHEMA({"device_id": "dev_car", "timeout": 500})
        self.assertEqual(VEHICLE_HVAC_START_SCHEMA({"device_id": "dev_car", "duration": 10.0})["duration"], 10)

    async def test_execute_command_maps_readable_names_to_bridge_aliases(self) -> None:
        speak = _descriptor(component="identifier_c1", capability="identifier_s1",
                            capability_role="speechsynthesis", command="speak",
                            arguments=(_phrase_argument(),))
        switch_on = _descriptor(component="identifier_c1", capability="identifier_w1", command="on")
        unlock = _descriptor(component="identifier_c1", capability="identifier_l1",
                             capability_role="lock", command="unlock")
        device = SimpleNamespace(commands=(speak, switch_on, unlock))
        client = SimpleNamespace(async_execute_command=AsyncMock())
        hass = self._hass(device, client)

        for capability, command, arguments, expected in (
            ("speechSynthesis", "speak", ["안녕"], "identifier_s1"),
            ("switch", "on", [], "identifier_w1"),
            ("identifier_w1", "on", [], "identifier_w1"),
            ("lock", "unlock", [], "identifier_l1"),
        ):
            client.async_execute_command.reset_mock()
            data = EXECUTE_COMMAND_SCHEMA({"device_id": "dev_001", "capability": capability,
                                           "command": command, "arguments": arguments,
                                           "confirm": False})
            await async_handle_execute_command(hass, SimpleNamespace(data=data))
            kwargs = client.async_execute_command.await_args.kwargs
            self.assertEqual((kwargs["component"], kwargs["capability"]), ("identifier_c1", expected))

    async def test_execute_command_refuses_to_guess_between_two_capabilities(self) -> None:
        first = _descriptor(component="identifier_c1", capability="identifier_a", command="on")
        second = _descriptor(component="identifier_c1", capability="identifier_b", command="on")
        client = SimpleNamespace(async_execute_command=AsyncMock())
        hass = self._hass(SimpleNamespace(commands=(first, second)), client)
        data = EXECUTE_COMMAND_SCHEMA({"device_id": "dev_001", "capability": "switch", "command": "on"})

        with self.assertRaisesRegex(Exception, "command_control_ambiguous"):
            await async_handle_execute_command(hass, SimpleNamespace(data=data))
        client.async_execute_command.assert_not_awaited()

    async def test_bridge_failures_become_readable_service_errors(self) -> None:
        # Other test modules may stub bridge_client; use the class services raised against.
        BridgeClientError = sys.modules["smartthings_web.services"].BridgeClientError

        speech = _descriptor(capability="speechSynthesis", command="speak",
                             arguments=(_phrase_argument(),))
        client = SimpleNamespace(
            async_list_commands=AsyncMock(return_value=_catalog(speech)),
            async_execute_command=AsyncMock(side_effect=BridgeClientError("command_execution_failed")),
        )
        hass = self._hass(object(), client)

        with self.assertRaises(sys.modules["homeassistant.exceptions"].HomeAssistantError) as raised:
            await async_handle_speak(
                hass, SimpleNamespace(data=SPEAK_SCHEMA({"device_id": "dev_001", "phrase": "hi"}))
            )
        self.assertIn("speak", str(raised.exception))
        self.assertNotIsInstance(raised.exception, BridgeClientError)


if __name__ == "__main__":
    unittest.main()
