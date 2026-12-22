"""Regression tests for fast entity updates and cheap inventory merges."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import models as models_module  # noqa: E402

from models import (  # noqa: E402
    BridgeCommandArgument,
    BridgeCommandDescriptor,
    BridgeControl,
    BridgeDevice,
    BridgeInventory,
    BridgeLocation,
    BridgeLocationAutomation,
    BridgeLocationMode,
    BridgeRule,
    BridgeScene,
    BridgeState,
    SmartThingsWebRuntime,
    primary_domain_ownership,
    sensor_state_owned_by_primary_domain,
)

START = "2026-12-20T00:00:00Z"
LATER = "2026-12-20T00:01:00Z"
SWITCH = ("main", "switch", "switch")
LEVEL = ("main", "switchLevel", "level")
WINDOW = 0.04


def _state(
    key: tuple[str, str, str], value: object, updated_at: str = START
) -> BridgeState:
    return BridgeState(*key, value, None, updated_at)


def _rule(executed_at: str | None = None, **changes: object) -> BridgeRule:
    values = {"rule_id": "identifier_rule1", "location_id": "loc_001", "name": "Night",
              "enabled": True, "executed_at": executed_at, **changes}
    return BridgeRule(**values)  # type: ignore[arg-type]


def _automation(*rules: BridgeRule, current: str = "identifier_home") -> BridgeLocationAutomation:
    return BridgeLocationAutomation(
        "loc_001",
        modes=(BridgeLocationMode("identifier_home", "Home", "Home"),
               BridgeLocationMode("identifier_away", "Away", "Away")),
        current_mode_id=current,
        can_set_mode=True,
        rules=rules or (_rule(),),
    )


def _inventory(sequence: int = 1) -> BridgeInventory:
    descriptor = BridgeCommandDescriptor(
        "main", "switchLevel", 1, "setLevel",
        (BridgeCommandArgument("level", True, False, {"type": "integer", "enum": [1, 2]}),),
        "advanced", "state", "Set level", "catalog",
    )
    devices = {}
    for index in range(3):
        states = {
            SWITCH: _state(SWITCH, "off"),
            LEVEL: _state(LEVEL, 10),
            ("main", "custom", "schedule"): _state(("main", "custom", "schedule"), {"days": ["mon"]}),
        }
        devices[f"dev_00{index}"] = BridgeDevice(
            f"dev_00{index}", "loc_001", "identifier_room", f"Lamp {index}", "light", True,
            states=states,
            controls={"level": BridgeControl("level", "number", "Level", *LEVEL, option_labels={"a": "A"})},
            commands=(descriptor,),
        )
    return BridgeInventory(
        sequence, True, "1.0.0", "7",
        {"loc_001": BridgeLocation("loc_001", "Home", "disarmed", START)},
        {"identifier_room": ("loc_001", "Living room")},
        devices,
        scenes={"scene_001": BridgeScene("scene_001", "loc_001", "Movie", START)},
        location_automations={"loc_001": _automation()},
    )


def _runtime(coalesce_ms: int = 0) -> SmartThingsWebRuntime:
    return SmartThingsWebRuntime(object(), "loc_001", _inventory(), listener_coalesce_ms=coalesce_ms)


def _event(sequence: int, key: tuple[str, str, str], value: object, second: int) -> dict[str, object]:
    return {
        "type": "state", "sequence": sequence, "deviceId": "dev_000",
        "state": {"component": key[0], "capability": key[1], "attribute": key[2], "value": value,
                  "unit": None, "updatedAt": f"2026-12-20T00:02:{second:02d}Z"},
    }


class LeadingEdgeNotificationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.runtime = _runtime(int(WINDOW * 1000))
        self.seen: list[object] = []

    def _value(self, key: tuple[str, str, str]) -> object:
        return self.runtime.inventory.devices["dev_000"].states[key].value

    async def test_a_single_state_entity_is_written_in_the_same_loop_turn(self) -> None:
        self.runtime.subscribe_state("dev_000", SWITCH, lambda: self.seen.append(self._value(SWITCH)))
        self.runtime.apply_state(_event(2, SWITCH, "on", 1))
        self.assertEqual(self.seen, ["on"])
        await asyncio.sleep(WINDOW * 3)
        # No second write of the same value, and the timer does not keep running.
        self.assertEqual(self.seen, ["on"])
        self.assertIsNone(self.runtime._listener_flush_handle)
        self.runtime.apply_state(_event(3, SWITCH, "off", 2))
        self.assertEqual(self.seen, ["on", "off"])

    async def test_a_fast_burst_keeps_order_and_ends_on_the_last_value(self) -> None:
        self.runtime.subscribe_state("dev_000", LEVEL, lambda: self.seen.append(self._value(LEVEL)))
        for step in range(20):
            self.runtime.apply_state(_event(2 + step, LEVEL, 20 + step, 1 + step))
        self.assertEqual(self.seen, [20])
        await asyncio.sleep(WINDOW * 3)
        self.assertEqual(self.seen, [20, 39])

    async def test_a_change_right_after_a_batch_waits_for_the_next_window(self) -> None:
        self.runtime.subscribe_state("dev_000", LEVEL, lambda: self.seen.append(self._value(LEVEL)))
        self.runtime.apply_state(_event(2, LEVEL, 20, 1))
        self.runtime.apply_state(_event(3, LEVEL, 21, 2))
        self.runtime._listener_flush_handle.cancel()
        self.runtime._flush_pending_listeners()
        self.runtime.apply_state(_event(4, LEVEL, 22, 3))
        self.assertEqual(self.seen, [20, 21])
        await asyncio.sleep(WINDOW * 3)
        self.assertEqual(self.seen, [20, 21, 22])

    async def test_device_entities_never_show_half_of_a_two_part_update(self) -> None:
        self.runtime.subscribe_device(
            "dev_000", lambda: self.seen.append((self._value(SWITCH), self._value(LEVEL)))
        )
        self.runtime.apply_state(_event(2, SWITCH, "on", 1))
        self.runtime.apply_state(_event(3, LEVEL, 80, 2))
        self.assertEqual(self.seen, [])
        await asyncio.sleep(WINDOW * 3)
        self.assertEqual(self.seen, [("on", 80)])

    async def test_one_callback_on_state_and_device_is_called_once(self) -> None:
        listener = lambda: self.seen.append(self._value(SWITCH))  # noqa: E731
        self.runtime.subscribe_state("dev_000", SWITCH, listener)
        self.runtime.subscribe_device("dev_000", listener)
        self.runtime.apply_state(_event(2, SWITCH, "on", 1))
        await asyncio.sleep(WINDOW * 3)
        self.assertEqual(self.seen, ["on"])

    async def test_discovery_stays_batched_behind_the_state_write(self) -> None:
        key = ("main", "battery", "battery")
        self.runtime.subscribe(lambda: self.seen.append("discovery"))
        self.runtime.subscribe_state("dev_000", key, lambda: self.seen.append("state"))
        self.runtime.apply_state(_event(2, key, 90, 1))
        self.assertEqual(self.seen, ["state"])
        await asyncio.sleep(WINDOW * 3)
        self.assertEqual(self.seen, ["state", "discovery"])

    async def test_unsubscribing_inside_the_window_releases_the_timer(self) -> None:
        remove = self.runtime.subscribe_state("dev_000", SWITCH, lambda: self.seen.append("state"))
        self.runtime.apply_state(_event(2, SWITCH, "on", 1))
        handle = self.runtime._listener_flush_handle
        self.assertIsNotNone(handle)
        remove()
        self.assertTrue(handle.cancelled())
        self.assertFalse(self.runtime._recent_state_listeners)


class ListenerFailureLogTests(unittest.TestCase):
    def test_a_broken_listener_logs_one_traceback_per_interval_with_a_count(self) -> None:
        runtime = _runtime()

        def broken() -> None:
            raise RuntimeError("entity write failed")

        runtime.subscribe_state("dev_000", LEVEL, broken)
        now = [100.0]
        with patch.object(models_module, "monotonic", lambda: now[0]), \
                self.assertLogs(level="ERROR") as captured:
            for step in range(5):
                runtime.apply_state(_event(2 + step, LEVEL, 20 + step, 1 + step))
            now[0] += 61
            runtime.apply_state(_event(10, LEVEL, 60, 30))
        self.assertEqual(
            [record.getMessage() for record in captured.records],
            ["runtime_listener_failed", "runtime_listener_failed:suppressed_4"],
        )

    def test_a_different_error_of_the_same_listener_is_still_logged(self) -> None:
        runtime = _runtime()
        errors: list[Exception] = [ValueError("first"), KeyError("second"), ValueError("third")]

        def broken() -> None:
            raise errors.pop(0)

        runtime.subscribe_state("dev_000", LEVEL, broken)
        with self.assertLogs(level="ERROR") as captured:
            for step in range(3):
                runtime.apply_state(_event(2 + step, LEVEL, 20 + step, 1 + step))
        self.assertEqual(
            [record.exc_info[0] for record in captured.records if record.exc_info],
            [ValueError, KeyError],
        )


class InventoryMergeSharingTests(unittest.TestCase):
    def test_unchanged_objects_are_reused_and_nothing_is_shared_with_the_fetched_copy(self) -> None:
        runtime = _runtime()
        before = runtime.inventory
        latest = deepcopy(before)
        latest.sequence = 2
        latest.devices["dev_001"].states[LEVEL] = _state(LEVEL, 55, LATER)
        schedule = ("main", "custom", "schedule")
        latest.devices["dev_001"].states[schedule] = _state(schedule, {"days": ["tue"]}, LATER)

        self.assertTrue(runtime.apply_inventory(latest))

        merged = runtime.inventory
        self.assertIs(merged.devices["dev_000"].states[SWITCH], before.devices["dev_000"].states[SWITCH])
        self.assertIs(merged.devices["dev_000"].commands, before.devices["dev_000"].commands)
        self.assertEqual(merged.devices["dev_001"].states[LEVEL].value, 55)
        for device_id, fetched in latest.devices.items():
            kept = merged.devices[device_id]
            self.assertIsNot(kept, fetched)
            self.assertIsNot(kept.states, fetched.states)
            self.assertIsNot(kept.controls, fetched.controls)
            for key, state in fetched.states.items():
                self.assertIsNot(kept.states[key], state)
        latest.devices["dev_001"].states[schedule].value["days"].append("wed")
        latest.devices["dev_000"].commands[0].arguments[0].schema["enum"].append(3)
        latest.devices["dev_000"].controls["level"].option_labels["b"] = "B"
        latest.rooms.clear()
        latest.scenes.clear()
        self.assertEqual(merged.devices["dev_001"].states[schedule].value, {"days": ["tue"]})
        self.assertEqual(merged.devices["dev_000"].commands[0].arguments[0].schema["enum"], [1, 2])
        self.assertEqual(merged.devices["dev_000"].controls["level"].option_labels, {"a": "A"})
        self.assertEqual(merged.rooms, {"identifier_room": ("loc_001", "Living room")})
        self.assertEqual(set(merged.scenes), {"scene_001"})

    def test_a_partial_inventory_keeps_other_devices_and_does_not_edit_the_old_one(self) -> None:
        runtime = _runtime()
        before = runtime.inventory
        frozen = deepcopy(before)
        latest = deepcopy(before)
        latest.ready = False
        latest.sequence = 2
        del latest.devices["dev_002"]
        latest.devices["dev_000"].states = {LEVEL: _state(LEVEL, 70, LATER)}

        self.assertTrue(runtime.apply_inventory(latest))

        self.assertEqual(before, frozen)
        self.assertEqual(set(runtime.inventory.devices), {"dev_000", "dev_001", "dev_002"})
        self.assertEqual(runtime.inventory.devices["dev_000"].states[SWITCH].value, "off")
        self.assertEqual(runtime.inventory.devices["dev_000"].states[LEVEL].value, 70)
        runtime.apply_state(_event(3, SWITCH, "on", 5))
        self.assertEqual(before, frozen)

    def test_an_older_or_equal_time_never_replaces_the_pushed_value(self) -> None:
        runtime = _runtime()
        runtime.apply_state(_event(2, LEVEL, 33, 1))
        for offset, updated_at in enumerate((START, "2026-12-20T00:02:01Z", None)):
            latest = _inventory(3 + offset)
            latest.devices["dev_000"].states[LEVEL] = _state(LEVEL, 99, updated_at)  # type: ignore[arg-type]
            runtime.apply_inventory(latest)
            self.assertEqual(runtime.inventory.devices["dev_000"].states[LEVEL].value, 33)


class DiscoveryNotificationTests(unittest.TestCase):
    """Global discovery runs for structure changes only."""

    def _apply(self, change: Callable[[BridgeInventory], None]) -> list[str]:
        runtime = _runtime()
        seen: list[str] = []
        runtime.subscribe(lambda: seen.append("global"))
        runtime.subscribe_location_automation(lambda: seen.append("automation"))
        latest = _inventory(2)
        change(latest)
        runtime.apply_inventory(latest)
        return sorted(seen)

    def test_values_and_rule_runs_do_not_trigger_discovery(self) -> None:
        def automation(*args: BridgeRule, **kwargs: str) -> Callable[[BridgeInventory], None]:
            return lambda item: item.location_automations.update(loc_001=_automation(*args, **kwargs))

        def device(**changes: object) -> Callable[[BridgeInventory], None]:
            return lambda item: item.devices.update(dev_000=replace(item.devices["dev_000"], **changes))

        def level(state: BridgeState) -> Callable[[BridgeInventory], None]:
            return lambda item: item.devices["dev_000"].states.update({LEVEL: state})

        cases: list[tuple[str, Callable[[BridgeInventory], None], list[str]]] = [
            ("nothing", lambda item: None, []),
            ("rule ran", automation(_rule(executed_at=LATER)), ["automation"]),
            ("rule switched off", automation(_rule(enabled=False)), ["automation"]),
            ("mode changed", automation(current="identifier_away"), ["automation"]),
            ("rule renamed", automation(_rule(name="Morning")), ["automation", "global"]),
            ("rule added", automation(_rule(), _rule(rule_id="identifier_rule2")), ["automation", "global"]),
            ("value", level(_state(LEVEL, 11, LATER)), []),
            ("value lost", level(_state(LEVEL, None, LATER)), ["global"]),
            ("unit", level(replace(_state(LEVEL, 10, LATER), unit="%")), ["global"]),
            ("role", level(replace(_state(LEVEL, 10, LATER), capability_role="level")), ["global"]),
            ("offline", device(online=False), []),
            ("device renamed", device(name="Desk lamp"), ["global"]),
            ("room", device(room_id=None), ["global"]),
            ("controls", device(controls={}), ["global"]),
            ("commands", device(commands=()), ["global"]),
            ("device removed", lambda item: item.devices.pop("dev_002"), ["global"]),
            ("device added", lambda item: item.devices.update(
                dev_009=replace(item.devices["dev_000"], device_id="dev_009")), ["global"]),
            ("room renamed", lambda item: item.rooms.update(identifier_room=("loc_001", "Den")), ["global"]),
            ("scene added", lambda item: item.scenes.update(
                scene_002=BridgeScene("scene_002", "loc_001", "Party", LATER)), ["global"]),
            ("armed", lambda item: item.locations.update(
                loc_001=BridgeLocation("loc_001", "Home", "armedAway", LATER)), ["global"]),
            ("bridge update", lambda item: setattr(item, "bridge_version", "1.0.1"), ["global"]),
        ]
        for name, change, expected in cases:
            with self.subTest(change=name):
                self.assertEqual(self._apply(change), expected)

    def test_a_listener_on_both_channels_is_called_once(self) -> None:
        runtime = _runtime()
        seen: list[str] = []
        listener = lambda: seen.append("entity")  # noqa: E731
        remove = (runtime.subscribe(listener), runtime.subscribe_location_automation(listener))
        latest = _inventory(2)
        latest.location_automations["loc_001"] = _automation(_rule(name="Morning"))
        runtime.apply_inventory(latest)
        self.assertEqual(seen, ["entity"])
        for item in remove:
            item()
        latest = _inventory(3)
        runtime.apply_inventory(latest)
        self.assertEqual(seen, ["entity"])


class PrimaryDomainOwnershipTests(unittest.TestCase):
    def test_a_shared_classification_gives_the_same_answer_for_every_state(self) -> None:
        attributes = sorted(
            models_module.MEDIA_ATTRIBUTES | models_module.FAN_ATTRIBUTES | models_module.COVER_ATTRIBUTES
            | {"level", "percent", "thermostatMode", "coolingSetpoint", "heatingSetpoint", "volume", "mute",
               "switch", "temperature", "battery", "hue", "latitude"}
        )
        states = [BridgeState("main", f"cap_{name}", name, 1, None, START) for name in attributes]
        for kind in ("light", "fan", "speaker", "tv", "blind", "thermostat", "sensor", None):
            for size in (1, 4, len(states)):
                chosen = states[:: max(1, len(states) // size)]
                device = BridgeDevice("dev_001", "loc_001", None, "Device", kind, True,
                                      states={state.key: state for state in chosen})
                ownership = primary_domain_ownership(device)
                for state in chosen:
                    with self.subTest(kind=kind, size=size, attribute=state.attribute):
                        self.assertEqual(
                            sensor_state_owned_by_primary_domain(device, state, ownership),
                            sensor_state_owned_by_primary_domain(device, state),
                        )


if __name__ == "__main__":
    unittest.main()
