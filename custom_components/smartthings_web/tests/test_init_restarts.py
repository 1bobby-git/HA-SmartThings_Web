"""Restart tests for user-chosen entity IDs and registry write traffic (issue #128)."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_init import (  # installs the Home Assistant stubs first
    BridgeControl,
    BridgeDevice,
    BridgeInventory,
    BridgeState,
    CONF_LOCATION_ID,
    DOMAIN,
    SmartThingsWebRuntime,
    integration,
)
from smartthings_web.entity_id_ownership import EntityIdRecord
from smartthings_web.models import entity_unique_id
from smartthings_web.naming import (
    canonical_entity_object_id,
    canonical_primary_control_object_id,
    state_object_id_name,
)

NOW = "2026-12-20T00:00:00Z"
OLD = datetime(2026, 1, 1, tzinfo=UTC)


class PlatformRegistry:
    """Entity registry that counts one event per changed row, like Home Assistant."""

    def __init__(self) -> None:
        self.rows: list[SimpleNamespace] = []
        self.events = 0
        self.renamed: list[tuple[str, str]] = []

    @property
    def entities(self) -> list[SimpleNamespace]:
        return self.rows

    def async_get(self, entity_id: str) -> SimpleNamespace | None:
        return next((row for row in self.rows if row.entity_id == entity_id), None)

    def async_get_entity_id(self, domain: str, platform: str, unique_id: str) -> str | None:
        return next(
            (
                row.entity_id
                for row in self.rows
                if (row.domain, row.platform, row.unique_id) == (domain, platform, unique_id)
            ),
            None,
        )

    def async_remove(self, entity_id: str) -> None:
        self.rows = [row for row in self.rows if row.entity_id != entity_id]

    def _apply(self, row: SimpleNamespace, **changes: object) -> SimpleNamespace:
        changes = {key: value for key, value in changes.items() if getattr(row, key) != value}
        if not changes:
            return row
        self.events += 1
        # Real registry entries are immutable; a caller must read the row again.
        fresh = SimpleNamespace(**{**vars(row), **changes})
        self.rows[self.rows.index(row)] = fresh
        return fresh

    def async_update_entity(self, entity_id: str, **changes: object) -> SimpleNamespace:
        row = self.async_get(entity_id)
        assert row is not None, entity_id
        new_entity_id = changes.pop("new_entity_id", None)
        if new_entity_id is not None:
            if self.async_get(new_entity_id) is not None:
                raise ValueError("already registered")
            self.renamed.append((entity_id, new_entity_id))
            changes["entity_id"] = new_entity_id
        new_unique_id = changes.pop("new_unique_id", None)
        if new_unique_id is not None:
            changes["unique_id"] = new_unique_id
        return self._apply(row, **changes)

    def async_get_or_create(
        self, domain: str, platform: str, unique_id: str, *, config_entry: object = None, **hints: object
    ) -> SimpleNamespace:
        entity_id = self.async_get_entity_id(domain, platform, unique_id)
        if entity_id is not None:
            return self._apply(self.async_get(entity_id), **hints)
        base = f"{domain}.{hints['suggested_object_id']}"
        entity_id, number = base, 2
        while self.async_get(entity_id) is not None:
            entity_id, number = f"{base}_{number}", number + 1
        row = SimpleNamespace(
            entity_id=entity_id,
            domain=domain,
            platform=platform,
            unique_id=unique_id,
            device_id="uuid",
            config_entry_id="entry_001",
            name=None,
            original_name=hints.get("original_name"),
            disabled_by=None,
            created_at=datetime.now(UTC),
            object_id_base=None,
            suggested_object_id=hints["suggested_object_id"],
        )
        self.rows.append(row)
        self.events += 1
        return row

    def rename_by_user(self, unique_id: str, entity_id: str) -> None:
        row = next(row for row in self.rows if row.unique_id == unique_id)
        row.entity_id = entity_id


def state(component: str, attribute: str, value: object = 1) -> BridgeState:
    return BridgeState(component, f"cap_{attribute}", attribute, value, None, NOW, component)


def build_inventory(names: dict[str, str] | None = None) -> BridgeInventory:
    """The reporter's button and fridge, two same-named sensors, a fan and switches."""
    names = names or {}
    devices: dict[str, BridgeDevice] = {}

    def add(device_id: str, name: str, room_id: str | None, *states: BridgeState,
            controls: tuple[BridgeControl, ...] = ()) -> None:
        devices[device_id] = BridgeDevice(
            device_id, "loc_001", room_id, names.get(device_id, name), None, True,
            states={item.key: item for item in states},
            controls={item.control_id: item for item in controls},
        )

    add("dev_knob", "Geosil Beoteun", "room_1", *(
        state(f"group-{group}", attribute)
        for group in (1, 2, 3)
        for attribute in ("button", "rotateAmount", "supportedAttributes", "supportedButtonValues")
    ))
    add("dev_fridge", "Naengjanggo", "room_2", *(
        state(component, "disabledCapabilities")
        for component in ("cooler", "freezer", "specialzone-01")
    ))
    add("dev_one", "Ondogye", "room_1", state("main", "temperature", 21), state("main", "humidity", 40))
    add("dev_two", "Ondogye", "room_2", state("main", "temperature", 22), state("main", "humidity", 41))
    toggle = BridgeControl("sw", "toggle", "Power", component="main", capability="cap_switch",
                           attribute="switch", commands=("on", "off"))
    speed = BridgeControl("fs", "slider", "Speed", component="main", capability="cap_fanSpeed",
                          attribute="fanSpeed", commands=("setNumber",), minimum=0, maximum=3, step=1)
    add("dev_fan", "Geosil Hwanpunggi", "room_1", state("main", "switch", "on"), state("main", "fanSpeed"),
        controls=(toggle, speed))
    add("dev_lamp", "Geosil Jomyeong", "room_1", state("main", "switch", "on"), controls=(toggle,))
    return BridgeInventory(
        1, True, "1.8.95", "7", {"loc_001": "Home"},
        {"room_1": ("loc_001", "Geosil"), "room_2": ("loc_001", "Jubang")}, devices,
    )


class Home:
    """A Home Assistant whose registry and storage survive restarts."""

    def __init__(self, *, with_record: bool = True) -> None:
        self.registry = PlatformRegistry()
        self.stored: object = None
        self.with_record = with_record

    def start(self, names: dict[str, str] | None = None, *, passes: int = 2) -> SmartThingsWebRuntime:
        """Run setup, the platforms and the passes after them once."""
        inventory = build_inventory(names)
        runtime = SmartThingsWebRuntime(object(), "loc_001", inventory)
        if self.with_record:
            runtime.entity_id_record = EntityIdRecord(json.loads(json.dumps(self.stored)))
        entry = SimpleNamespace(
            entry_id="entry_001", data={CONF_LOCATION_ID: "loc_001"}, runtime_data=runtime
        )
        with (
            patch.object(integration.er, "async_get", lambda _hass: self.registry),
            patch.object(
                integration.er, "async_entries_for_config_entry",
                lambda _registry, _entry_id: list(self.registry.rows),
            ),
            patch.object(integration.dr, "async_get", lambda _hass: SimpleNamespace(devices=[])),
        ):
            integration._migrate_entity_registry(object(), entry, inventory, before_platforms=True)
            self.load_platforms(runtime)
            for _ in range(passes):
                integration._migrate_entity_registry(object(), entry, inventory)
        if self.with_record:
            self.stored = runtime.entity_id_record.as_dict()
        self.entry = entry
        return runtime

    def load_platforms(self, runtime: SmartThingsWebRuntime) -> None:
        """Do what entity.py and Home Assistant's entity platform do for each entity."""
        inventory = runtime.inventory
        for device in inventory.devices.values():
            entities: list[tuple[str, str, str | None]] = []
            for item in device.states.values():
                if item.attribute in {"switch", "fanSpeed"}:
                    continue
                entities.append((
                    "event" if item.attribute == "button" else "sensor",
                    entity_unique_id(device.device_id, item),
                    canonical_entity_object_id(
                        inventory, device, state_object_id_name(inventory, device, item)
                    ),
                ))
            primary = canonical_primary_control_object_id(inventory, device)
            if device.device_id == "dev_fan":
                entities.append(("fan", "dev_fan_fan", primary))
            if device.device_id == "dev_lamp":
                entities.append(("switch", "dev_lamp_main_cap_switch_switch", primary))
            for domain, unique_id, object_id in entities:
                runtime.remember_suggested_object_id(domain, unique_id, object_id, device)
                self.registry.async_get_or_create(
                    domain, DOMAIN, unique_id, object_id_base=None, suggested_object_id=object_id,
                    **({"original_name": "전원"} if domain == "switch" else {}),
                )

    def ids(self) -> dict[str, str]:
        return {row.unique_id: row.entity_id for row in self.registry.rows}

    def end_of_first_day(self) -> None:
        """Rows are no longer new once Home Assistant restarts later."""
        for row in self.registry.rows:
            row.created_at = OLD


CUSTOM_IDS = {
    # The issue's own examples: every number at the end is a group or a zone.
    "dev_knob_group-1_cap_button_button": "event.living_room_button_button_group_1",
    "dev_knob_group-2_cap_button_button": "event.living_room_button_button_group_2",
    "dev_knob_group-3_cap_button_button": "event.living_room_button_button_group_3",
    "dev_knob_group-2_cap_rotateAmount_rotateAmount": "sensor.living_room_button_rotate_amount_group_2",
    "dev_fridge_specialzone-01_cap_disabledCapabilities_disabledCapabilities":
        "sensor.refrigerator_disabled_capabilities_specialzone_01",
    # No number, a number in the middle, and the device's own prefix.
    "dev_knob_group-1_cap_rotateAmount_rotateAmount": "sensor.my_knob",
    "dev_knob_group-3_cap_rotateAmount_rotateAmount": "sensor.living_1_room_button",
    "dev_knob_group-1_cap_supportedAttributes_supportedAttributes": "sensor.geosil_beoteun_my_group_1",
    # Looks like a collision number, a repeated token or a room prefix.
    "dev_one_main_cap_temperature_temperature": "sensor.ondogye_temperature_7",
    "dev_one_main_cap_humidity_humidity": "sensor.ondo_ondo_humidity",
    "dev_two_main_cap_humidity_humidity": "sensor.geosil_my_humidity",
    # Primary controls without any number.
    "dev_fan_fan": "fan.my_bathroom_fan",
    "dev_lamp_main_cap_switch_switch": "switch.reading_light",
}


class UserEntityIdTests(unittest.TestCase):
    """An ID that the user edited survives restarts, whatever it looks like."""

    def rename(self, home: Home) -> dict[str, str]:
        for unique_id, entity_id in CUSTOM_IDS.items():
            home.registry.rename_by_user(unique_id, entity_id)
        return home.ids()

    def test_custom_ids_survive_restarts_with_the_name_at_its_default(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        expected = self.rename(home)
        for _ in range(3):
            home.start()
            self.assertEqual(home.ids(), expected)
        self.assertEqual(home.registry.renamed, [])

    def test_custom_ids_survive_the_first_start_after_an_upgrade(self) -> None:
        for hints in ("1.8.93", "platform", "none"):
            with self.subTest(hints=hints):
                home = Home(with_record=False)
                home.start()
                home.end_of_first_day()
                expected = self.rename(home)
                for row in home.registry.rows:
                    if hints == "1.8.93":
                        # 1.8.93 stored its own numbered name beside the custom ID.
                        row.object_id_base = row.suggested_object_id.partition("beoteun_")[2] or "1"
                        row.original_name = "Button (1)"
                    elif hints == "none":
                        row.suggested_object_id = None
                home.with_record = True
                for _ in range(3):
                    home.start()
                    self.assertEqual(home.ids(), expected)

    def test_number_only_in_the_metadata_is_no_reason_to_rename(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        unique_id = "dev_knob_group-1_cap_button_button"
        home.registry.rename_by_user(unique_id, "event.my_knob")
        home.stored = None
        row = home.registry.async_get("event.my_knob")
        row.original_name = "Button (1)"
        row.suggested_object_id = "geosil_beoteun_button_1"
        home.start()
        self.assertEqual(home.ids()[unique_id], "event.my_knob")

    def test_same_names_keep_their_numbers_when_the_first_id_is_free_again(self) -> None:
        home = Home()
        home.start()
        first, second = (f"dev_{item}_main_cap_temperature_temperature" for item in ("one", "two"))
        self.assertEqual(home.ids()[second], "sensor.ondogye_temperature_2")
        home.end_of_first_day()
        home.registry.rename_by_user(first, "sensor.living_temperature")
        home.start()
        self.assertEqual(home.ids()[first], "sensor.living_temperature")
        self.assertEqual(home.ids()[second], "sensor.ondogye_temperature_2")

    def test_new_row_gives_up_a_collision_number_that_was_only_needed_at_setup(self) -> None:
        home = Home()
        blocker = home.registry.async_get_or_create(
            "sensor", "other", "blocker", suggested_object_id="ondogye_humidity"
        )
        runtime = home.start(passes=1)
        unique_id = "dev_one_main_cap_humidity_humidity"
        numbered = "sensor.ondogye_humidity_2"
        self.assertEqual(home.ids()[unique_id], numbered)
        home.registry.rows.remove(home.registry.async_get(blocker.entity_id))
        with (
            patch.object(integration.er, "async_get", lambda _hass: home.registry),
            patch.object(
                integration.er, "async_entries_for_config_entry",
                lambda _registry, _entry_id: list(home.registry.rows),
            ),
        ):
            integration._migrate_entity_registry(object(), home.entry, runtime.inventory)
        self.assertEqual(home.ids()[unique_id], numbered.removesuffix("_2"))

    def test_user_number_on_a_restored_row_is_not_taken_for_a_collision(self) -> None:
        """Home Assistant restores a deleted row with its old ID and creation time."""
        home = Home()
        home.start()
        home.end_of_first_day()
        unique_id = "dev_one_main_cap_humidity_humidity"
        custom = "sensor.ondogye_humidity_5"
        home.registry.rename_by_user(unique_id, custom)
        home.stored = None
        for _ in range(2):
            home.start()
            self.assertEqual(home.ids()[unique_id], custom)

    def test_device_rename_moves_generated_ids_only(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        custom = "dev_one_main_cap_humidity_humidity"
        home.registry.rename_by_user(custom, "sensor.bedroom_1")
        home.start({"dev_one": "Seojae Ondogye"})
        ids = home.ids()
        self.assertEqual(ids[custom], "sensor.bedroom_1")
        self.assertEqual(
            ids["dev_one_main_cap_temperature_temperature"], "sensor.seojae_ondogye_temperature"
        )
        self.assertEqual(ids["dev_two_main_cap_temperature_temperature"], "sensor.ondogye_temperature_2")
        before = home.ids()
        home.start({"dev_one": "Seojae Ondogye"})
        self.assertEqual(home.ids(), before)

    def test_early_generated_forms_are_still_repaired_once(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        home.stored = None
        unique_id = "dev_knob_group-1_cap_button_button"
        for legacy in (
            "event.geosil_geosil_beoteun_button_group_1",
            "event.beoteun_button_group_1",
            "event.smartthings_device_dev_knob_button_group_1",
        ):
            with self.subTest(legacy=legacy):
                home.registry.rename_by_user(unique_id, legacy)
                home.stored = None
                home.start()
                self.assertEqual(home.ids()[unique_id], "event.geosil_beoteun_button_group_1")

    def test_room_free_control_ids_do_not_flip_between_starts(self) -> None:
        home = Home(with_record=False)
        for _ in range(3):
            home.start(passes=3)
            self.assertEqual(home.ids()["dev_fan_fan"], "fan.hwanpunggi")
            self.assertEqual(home.ids()["dev_lamp_main_cap_switch_switch"], "switch.jomyeong")
        self.assertEqual(home.registry.renamed, [])


class RegistryTrafficTests(unittest.TestCase):
    """A start without changes must not write to the entity registry."""

    def test_restart_writes_nothing(self) -> None:
        home = Home()
        home.start()
        self.assertEqual(home.registry.events, len(home.registry.rows))
        home.end_of_first_day()
        for _ in range(3):
            home.registry.events = 0
            home.start()
            self.assertEqual(home.registry.events, 0)

    def test_upgrade_writes_each_row_at_most_once(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        home.stored = None
        for row in home.registry.rows:
            row.object_id_base = "stored_by_1_8_93"
        home.registry.events = 0
        home.start()
        self.assertLessEqual(home.registry.events, len(home.registry.rows))
        home.registry.events = 0
        home.start()
        self.assertEqual(home.registry.events, 0)

    def test_steady_pass_does_not_derive_any_name(self) -> None:
        home = Home()
        home.start()
        home.end_of_first_day()
        with (
            patch.object(integration, "_rename_to_derived_entity_id", side_effect=AssertionError),
            patch(
                "smartthings_web.entity_id_ownership.EntityIdOwnership._has_generated_form",
                side_effect=AssertionError,
            ),
        ):
            home.start()


class PlatformRowTests(unittest.TestCase):
    """Rows of other platforms on the same state keep their place."""

    def test_lock_and_sensor_of_one_state_survive_every_pass(self) -> None:
        home = Home()
        lock = BridgeState("identifier_main", "identifier_lock", "lock", "locked", None, NOW, "main")
        device = BridgeDevice("dev_door", "loc_001", "room_1", "Hyeongwan Mun", None, True,
                              states={lock.key: lock})
        unique_id = entity_unique_id("dev_door", lock)

        without_door = build_inventory

        def with_door(names: dict[str, str] | None = None) -> BridgeInventory:
            inventory = without_door(names)
            inventory.devices[device.device_id] = device
            return inventory

        load = Home.load_platforms

        def with_lock(self: Home, runtime: SmartThingsWebRuntime) -> None:
            load(self, runtime)
            object_id = canonical_entity_object_id(runtime.inventory, device, "lock")
            runtime.remember_suggested_object_id("lock", unique_id, object_id, device)
            self.registry.async_get_or_create(
                "lock", DOMAIN, unique_id, object_id_base=None, suggested_object_id=object_id
            )

        with patch.object(Home, "load_platforms", with_lock), patch(
            f"{__name__}.build_inventory", with_door
        ):
            for _ in range(3):
                home.registry.events = 0
                home.start()
        rows = [row.entity_id for row in home.registry.rows if row.unique_id == unique_id]
        self.assertEqual(sorted(rows), ["lock.hyeongwan_mun_lock", "sensor.hyeongwan_mun_lock"])
        self.assertEqual(home.registry.events, 0)


class EntityIdStorageTests(unittest.IsolatedAsyncioTestCase):
    """The record is written, reloaded and removed with its config entry."""

    async def test_record_round_trip_and_removal(self) -> None:
        entry = SimpleNamespace(entry_id="entry_store")
        store = integration._entity_id_store(object(), entry)
        record = await integration._async_load_entity_id_record(store)
        record.set("sensor|a", "sensor.a", ("Device", None))
        again = await integration._async_load_entity_id_record(store)
        self.assertEqual(again.entity_id("sensor|a"), "sensor.a")
        self.assertEqual(again.names("sensor|a"), ("Device", None))
        again.move("sensor|a", "sensor|b")
        again.keep_only({"sensor|b"})
        self.assertIsNone(again.entity_id("sensor|a"))
        self.assertEqual(again.entity_id("sensor|b"), "sensor.a")
        again.keep_only(set())
        self.assertIsNone(again.entity_id("sensor|b"))
        await integration.async_remove_entry(object(), entry)
        self.assertNotIn(f"{DOMAIN}.entity_ids.entry_store", integration.Store.files)

    async def test_unload_saves_before_a_reload_reads(self) -> None:
        entry = SimpleNamespace(entry_id="entry_reload")
        record = EntityIdRecord()
        record.set("sensor|a", "sensor.a", ("Device", "Room"))
        entry.runtime_data = SimpleNamespace(
            entity_id_record=record, entity_id_store=integration._entity_id_store(object(), entry)
        )
        for unloaded, expected in ((False, False), (True, True)):
            hass = SimpleNamespace(config_entries=SimpleNamespace(
                async_unload_platforms=lambda *_args, result=unloaded: asyncio.sleep(0, result)
            ))
            self.assertIs(await integration.async_unload_entry(hass, entry), unloaded)
            self.assertIs(f"{DOMAIN}.entity_ids.entry_reload" in integration.Store.files, expected)

    def test_damaged_storage_counts_as_no_record(self) -> None:
        for data in (None, [], {"rows": []}, {"rows": {"a": "b", "c": ["d"], "e": ["f", 1, "g"], 5: ["h", "i", "j"]}}):
            self.assertEqual(EntityIdRecord(data).as_dict(), {"rows": {}})


if __name__ == "__main__":
    unittest.main()
