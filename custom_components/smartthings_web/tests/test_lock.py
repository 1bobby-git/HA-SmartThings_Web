"""Door lock entities: the SmartThings lock capability and a vehicle's doors."""

from __future__ import annotations

from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import AsyncMock


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
package = sys.modules.setdefault("smartthings_web", ModuleType("smartthings_web"))
package.__path__ = [str(PACKAGE_ROOT)]  # type: ignore[attr-defined]
package.SmartThingsWebConfigEntry = object  # type: ignore[attr-defined]

sys.modules.setdefault("homeassistant", ModuleType("homeassistant"))
sys.modules.setdefault("homeassistant.components", ModuleType("homeassistant.components"))
lock_module = ModuleType("homeassistant.components.lock")


class LockEntity:
    """Minimal HA lock entity stub."""


lock_module.LockEntity = LockEntity  # type: ignore[attr-defined]
sys.modules["homeassistant.components.lock"] = lock_module

core_module = sys.modules.setdefault("homeassistant.core", ModuleType("homeassistant.core"))
core_module.HomeAssistant = getattr(core_module, "HomeAssistant", object)  # type: ignore[attr-defined]

exceptions_module = sys.modules.setdefault("homeassistant.exceptions", ModuleType("homeassistant.exceptions"))
if not hasattr(exceptions_module, "HomeAssistantError"):
    exceptions_module.HomeAssistantError = type("HomeAssistantError", (Exception,), {})  # type: ignore[attr-defined]
HomeAssistantError = exceptions_module.HomeAssistantError  # type: ignore[attr-defined]

sys.modules.setdefault("homeassistant.helpers", ModuleType("homeassistant.helpers"))
entity_platform = sys.modules.setdefault(
    "homeassistant.helpers.entity_platform", ModuleType("homeassistant.helpers.entity_platform")
)
entity_platform.AddConfigEntryEntitiesCallback = object  # type: ignore[attr-defined]

entity_module = ModuleType("smartthings_web.entity")


class SmartThingsWebEntity:
    """Minimal integration entity base stub."""

    def __init__(self, runtime: object, device: object, state: object, _name: str | None = None, **_kwargs: object) -> None:
        self.runtime = runtime
        self.device_id = device.device_id  # type: ignore[attr-defined]
        self.state_key = state.key  # type: ignore[attr-defined]
        self._attr_unique_id = "_".join((self.device_id, *self.state_key))

    @property
    def bridge_device(self):
        return self.runtime.inventory.devices.get(self.device_id)

    @property
    def bridge_state(self):
        device = self.bridge_device
        return device.states.get(self.state_key) if device is not None else None

    @property
    def available(self) -> bool:
        device = self.bridge_device
        return device is not None and device.online and self.bridge_state is not None


entity_module.SmartThingsWebEntity = SmartThingsWebEntity  # type: ignore[attr-defined]
_previous_entity_module = sys.modules.get("smartthings_web.entity")
sys.modules["smartthings_web.entity"] = entity_module
sys.modules.pop("smartthings_web.lock", None)

from smartthings_web.models import (  # noqa: E402
    BridgeCommandArgument,
    BridgeCommandDescriptor,
    BridgeCommandOmission,
    BridgeDevice,
    BridgeInventory,
    BridgeState,
    SmartThingsWebRuntime,
)
from smartthings_web.lock import (  # noqa: E402
    BridgeClientError,
    SmartThingsWebDoorLock,
    SmartThingsWebVehicleLock,
    async_setup_entry,
)

if _previous_entity_module is not None:
    sys.modules["smartthings_web.entity"] = _previous_entity_module


def _command(command: str, *, arguments: tuple[BridgeCommandArgument, ...] = (),
             role: str = "vehicledoorstate", capability: str = "identifier_door") -> BridgeCommandDescriptor:
    return BridgeCommandDescriptor(
        component="identifier_main", capability=capability, capability_version=1, command=command,
        arguments=arguments, transport="advanced", confirmation="accepted_receipt", label=command,
        label_source="capability", component_role="main", capability_role=role,
    )


def _car(value: object, *commands: BridgeCommandDescriptor) -> BridgeDevice:
    lock_state = BridgeState("identifier_main", "identifier_door", "lockState", value, None,
                             "2026-12-17T00:00:00Z", "main", "vehicledoorstate")
    doors = BridgeState("identifier_main", "identifier_door", "doors", "closed", None,
                        "2026-12-17T00:00:00Z", "main", "vehicledoorstate")
    return BridgeDevice("dev_car", "loc_001", "room_001", "Car", None, True,
                        states={lock_state.key: lock_state, doors.key: doors}, commands=commands)


def _runtime(device: BridgeDevice, client: object) -> SmartThingsWebRuntime:
    inventory = BridgeInventory(1, True, "0.1.128", "4:test", {"loc_001": "Home"},
                                {"room_001": ("loc_001", "거실")}, {device.device_id: device})
    return SmartThingsWebRuntime(client, "loc_001", inventory)


class SmartThingsWebVehicleLockTests(unittest.IsolatedAsyncioTestCase):
    async def _setup(self, device: BridgeDevice, client: object = object()) -> list[object]:
        entry = SimpleNamespace(runtime_data=_runtime(device, client), async_on_unload=lambda _callback: None)
        added: list[object] = []
        await async_setup_entry(object(), entry, added.extend)
        return added

    async def test_one_lock_for_the_lock_state_when_both_commands_exist(self) -> None:
        added = await self._setup(_car("locked", _command("lock"), _command("unlock")))
        self.assertEqual([type(item) for item in added], [SmartThingsWebVehicleLock])
        self.assertEqual(added[0].state_key, ("identifier_main", "identifier_door", "lockState"))
        self.assertEqual(added[0]._attr_translation_key, "vehicle_door_lock")
        self.assertIs(added[0].available, True)

    async def test_reports_only_the_cars_own_lock_state(self) -> None:
        for value, expected in (("locked", True), ("unlocked", False), ("unknown", None), (None, None)):
            added = await self._setup(_car(value, _command("lock"), _command("unlock")))
            self.assertIs(added[0].is_locked, expected, value)

    async def test_no_lock_without_both_safe_commands(self) -> None:
        argument = BridgeCommandArgument("code", True, False, {"type": "string"})
        for commands in (
            (_command("lock"),),
            (_command("lock"), _command("unlock", arguments=(argument,))),
            (_command("lock", role="lock"), _command("unlock", role="lock")),
            (),
        ):
            self.assertEqual(await self._setup(_car("locked", *commands)), [], commands)

    async def test_lock_and_unlock_are_receipt_only_with_the_vehicle_timeout(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        added = await self._setup(_car("locked", _command("lock"), _command("unlock")), client)
        await added[0].async_unlock()
        await added[0].async_lock()
        calls = client.async_execute_command.await_args_list
        self.assertEqual([call.kwargs["command"] for call in calls], ["unlock", "lock"])
        for call in calls:
            self.assertEqual(call.kwargs | {"command": None}, {
                "target_type": "device", "target_id": "dev_car", "component": "identifier_main",
                "capability": "identifier_door", "command": None, "arguments": [],
                "require_advanced": True, "confirm": False, "timeout": 60,
            })
        self.assertIs(added[0].is_locked, True)

    async def test_a_command_that_disappears_is_refused_and_the_lock_goes_unavailable(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        runtime_device = _car("locked", _command("lock"), _command("unlock"))
        added = await self._setup(runtime_device, client)
        added[0].runtime.inventory.devices["dev_car"] = _car("locked", _command("lock"))
        self.assertIs(added[0].available, False)
        with self.assertRaises(HomeAssistantError):
            await added[0].async_unlock()
        client.async_execute_command.assert_not_awaited()


def _door_command(command: str, **changes: object) -> BridgeCommandDescriptor:
    values: dict[str, object] = {
        "component": "identifier_main", "capability": "identifier_lock", "capability_version": 1,
        "command": command, "arguments": (), "transport": "advanced",
        "confirmation": "accepted_receipt", "label": command, "label_source": "capability",
        "component_role": "main", "capability_role": "lock",
    }
    return BridgeCommandDescriptor(**(values | changes))


def _door(
    value: object,
    *commands: BridgeCommandDescriptor,
    supported: object = None,
    omissions: tuple[BridgeCommandOmission, ...] = (),
) -> BridgeDevice:
    """A Samsung SHP-DR900 style Zigbee lock: the Bridge gives states no lock role."""
    updated = "2026-12-20T00:00:00Z"
    states = [
        BridgeState("identifier_main", "identifier_lock", "lock", value, None, updated, "main"),
        BridgeState("identifier_main", "identifier_battery", "battery", 90, "%", updated, "main"),
    ]
    if supported is not None:
        states.append(BridgeState("identifier_main", "identifier_lock", "supportedLockCommands",
                                  supported, None, updated, "main"))
    return BridgeDevice("dev_door", "loc_001", "room_001", "현관 도어락", None, True,
                        states={state.key: state for state in states}, commands=commands,
                        command_omissions=omissions)


class SmartThingsWebDoorLockTests(unittest.IsolatedAsyncioTestCase):
    """Zigbee door locks get a control beside their existing state sensor (#127)."""

    _setup = SmartThingsWebVehicleLockTests._setup

    async def test_one_lock_beside_the_lock_state(self) -> None:
        added = await self._setup(_door("locked", _door_command("lock"), _door_command("unlock")))

        self.assertEqual([type(item) for item in added], [SmartThingsWebDoorLock])
        self.assertEqual(added[0]._attr_unique_id, "dev_door_identifier_main_identifier_lock_lock")
        self.assertEqual(added[0]._attr_translation_key, "door_lock")
        self.assertIs(added[0].available, True)

    async def test_only_a_fully_locked_report_reads_as_locked(self) -> None:
        for value, expected in (
            ("locked", True), ("unlocked", False), ("unlocked with timeout", False),
            ("not fully locked", False), ("unknown", None), (None, None), (1, None),
        ):
            with self.subTest(value=value):
                added = await self._setup(_door(value, _door_command("unlock")))
                self.assertIs(added[0].is_locked, expected)
                self.assertEqual(added[0].extra_state_attributes, {"smartthings_raw_value": value})

    async def test_commands_are_receipt_only_and_never_fake_the_state(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        added = await self._setup(
            _door("locked", _door_command("lock"), _door_command("unlock")), client)
        await added[0].async_unlock()
        await added[0].async_lock()

        self.assertEqual([call.kwargs for call in client.async_execute_command.await_args_list], [
            {
                "target_type": "device", "target_id": "dev_door", "component": "identifier_main",
                "capability": "identifier_lock", "command": command, "arguments": [],
                "require_advanced": True, "confirm": False,
            }
            for command in ("unlock", "lock")
        ])
        self.assertIs(added[0].is_locked, True)

    async def test_unlock_only_lock_still_gets_an_entity_but_refuses_lock(self) -> None:
        for device in (
            _door("locked", _door_command("unlock")),
            _door("locked", _door_command("lock"), _door_command("unlock"), supported=["unlock"]),
        ):
            client = SimpleNamespace(async_execute_command=AsyncMock())
            added = await self._setup(device, client)
            self.assertIs(added[0].available, True)
            with self.assertRaises(HomeAssistantError):
                await added[0].async_lock()
            client.async_execute_command.assert_not_awaited()
            await added[0].async_unlock()
            client.async_execute_command.assert_awaited_once()

    async def test_empty_supported_commands_mean_unknown_not_unsupported(self) -> None:
        added = await self._setup(_door("locked", _door_command("lock"), supported=[]))
        self.assertEqual(len(added), 1)

    async def test_no_lock_without_an_exact_standard_lock_command(self) -> None:
        code = BridgeCommandArgument("code", True, False, {"type": "string"})
        cases = {
            "blocked by an older Bridge": _door("locked"),
            "no role": _door("locked", _door_command("unlock", capability_role=None)),
            "vehicle role": _door("locked", _door_command("unlock", capability_role="vehicledoorstate")),
            "other capability": _door("locked", _door_command("unlock", capability="identifier_codes")),
            "other component": _door("locked", _door_command("unlock", component="identifier_sub")),
            "asks for a code": _door("locked", _door_command("unlock", arguments=(code,))),
            "state confirmation": _door("locked", _door_command("unlock", confirmation="state")),
            "duplicated": _door("locked", _door_command("unlock"), _door_command("unlock")),
            "omitted": _door("locked", _door_command("unlock"), omissions=(
                BridgeCommandOmission("identifier_main", "identifier_lock", None, "dangerous_command"),)),
            "unlatch only": _door("locked", _door_command("unlatch")),
            "code management": _door("locked", _door_command("setCode"), _door_command("deleteCode")),
        }
        for label, device in cases.items():
            with self.subTest(label):
                self.assertEqual(await self._setup(device), [])

    async def test_garage_doors_and_valves_are_not_locks(self) -> None:
        for attribute, commands in (("door", ("open", "close")), ("valve", ("open", "close"))):
            device = _door("locked", *(_door_command(command) for command in commands))
            state = BridgeState("identifier_main", "identifier_lock", attribute, "closed", None,
                                "2026-12-20T00:00:00Z", "main")
            device.states = {state.key: state}
            self.assertEqual(await self._setup(device), [], attribute)

    async def test_bridge_refusal_and_read_only_mode_become_readable_errors(self) -> None:
        for code in ("unsupported_command", "smartthings_web_read_only"):
            client = SimpleNamespace(
                async_execute_command=AsyncMock(side_effect=BridgeClientError(code)))
            added = await self._setup(_door("locked", _door_command("unlock")), client)
            self.assertIs(added[0].is_locked, True)
            with self.assertRaises(HomeAssistantError):
                await added[0].async_unlock()

    async def test_a_withdrawn_command_makes_the_lock_unavailable(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        added = await self._setup(_door("locked", _door_command("unlock")), client)
        added[0].runtime.inventory.devices["dev_door"] = _door("locked")

        self.assertIs(added[0].available, False)
        with self.assertRaises(HomeAssistantError):
            await added[0].async_unlock()
        client.async_execute_command.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
