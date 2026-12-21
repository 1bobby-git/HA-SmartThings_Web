"""Location modes and automation rules from the Bridge inventory."""

from __future__ import annotations

import asyncio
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
_exceptions = sys.modules.setdefault("homeassistant.exceptions", ModuleType("homeassistant.exceptions"))
if not hasattr(_exceptions, "HomeAssistantError"):
    _exceptions.HomeAssistantError = type("HomeAssistantError", (Exception,), {})  # type: ignore[attr-defined]

# Other platform tests leave a partial bridge_client stub behind; load the real one.
_stub_bridge_client = sys.modules.get("smartthings_web.bridge_client")
if _stub_bridge_client is not None and not hasattr(_stub_bridge_client, "parse_inventory"):
    sys.modules.pop("smartthings_web.bridge_client")
    sys.modules.pop("smartthings_web.location_automation", None)
else:
    _stub_bridge_client = None

from smartthings_web.bridge_client import (  # noqa: E402
    BridgeClientError,
    parse_inventory,
    parse_location_automations,
)
from smartthings_web.location_automation import (  # noqa: E402
    LocationModeSelectLogic as SmartThingsWebLocationModeSelect,
    RuleButtonLogic as SmartThingsWebRuleButton,
    RuleSwitchLogic as SmartThingsWebRuleSwitch,
    has_location_modes,
    location_rules,
    mode_options,
)

if _stub_bridge_client is not None:
    sys.modules["smartthings_web.bridge_client"] = _stub_bridge_client
from smartthings_web.models import (  # noqa: E402
    BridgeLocationMode,
    SmartThingsWebRuntime,
    parse_command_result,
)


def _raw_inventory(sequence: int = 5, automations: list | None = None) -> dict:
    return {
        "schemaVersion": 1,
        "sequence": sequence,
        "ready": True,
        "bridgeVersion": "1.8.87",
        "protocolVersion": "7",
        "locations": [{"id": "loc_001", "name": "Home"}],
        "rooms": [],
        "devices": [],
        "scenes": [],
        "locationAutomations": automations if automations is not None else [{
            "locationId": "loc_001",
            "modes": {
                "items": [
                    {"id": "identifier_away", "name": "Away", "label": "외출"},
                    {"id": "identifier_home", "name": "Home", "label": "귀가"},
                    {"id": "bad", "name": "Bad", "label": "Bad"},
                ],
                "currentModeId": "identifier_home",
                "canSet": True,
            },
            "rules": {"items": [
                {"id": "identifier_rule1", "name": "현관 조명", "enabled": True, "executionLocation": "Local"},
                {"id": "identifier_rule2", "name": "", "enabled": True},
            ]},
        }],
    }


class LocationAutomationParseTests(unittest.TestCase):
    def test_parses_aliases_only_and_drops_malformed_items(self) -> None:
        inventory = parse_inventory(_raw_inventory())
        automation = inventory.location_automations["loc_001"]
        self.assertEqual([mode.mode_id for mode in automation.modes], ["identifier_away", "identifier_home"])
        self.assertEqual(automation.current_mode_id, "identifier_home")
        self.assertTrue(automation.can_set_mode)
        self.assertEqual([rule.rule_id for rule in automation.rules], ["identifier_rule1"])
        self.assertEqual(automation.rules[0].execution_location, "Local")

    def test_ignores_unknown_locations_and_bad_shapes(self) -> None:
        self.assertEqual(parse_location_automations("x", {"loc_001"}), {})
        self.assertEqual(parse_location_automations([{"locationId": "loc_999", "modes": {"items": []}}], {"loc_001"}), {})
        partial = parse_location_automations([{"locationId": "loc_001"}], {"loc_001"})["loc_001"]
        self.assertIsNone(partial.modes)
        self.assertIsNone(partial.rules)

    def test_repeated_labels_get_their_mode_name(self) -> None:
        options = mode_options((
            BridgeLocationMode("identifier_a", "Night", "취침"),
            BridgeLocationMode("identifier_b", "Sleep", "취침"),
        ))
        self.assertEqual(options, {"취침 (Night)": "identifier_a", "취침 (Sleep)": "identifier_b"})

    def test_command_results_accept_advanced_reads_only_for_locations_and_rules(self) -> None:
        raw = {"schemaVersion": 1, "clientRequestId": "ha_1", "status": "confirmed", "sequence": 3,
               "transport": "advanced", "confirmation": "advanced_read", "lifecycle": "CONFIRMED_BY_STATUS"}
        self.assertIsNotNone(parse_command_result(raw, "ha_1", "location"))
        self.assertIsNotNone(parse_command_result(raw, "ha_1", "rule"))
        self.assertIsNone(parse_command_result(raw, "ha_1", "device"))
        already = {**raw, "status": "already_confirmed"}
        self.assertIsNotNone(parse_command_result(already, "ha_1", "rule"))
        accepted = {**raw, "status": "accepted_unconfirmed", "confirmation": "accepted_receipt",
                    "lifecycle": "ACCEPTED_UNCONFIRMED"}
        self.assertIsNotNone(parse_command_result(accepted, "ha_1", "rule"))
        self.assertIsNone(parse_command_result(accepted, "ha_1", "location"))
        # Hub ping is confirmed by its answer; reboot and Z-Wave repair are only accepted.
        self.assertIsNotNone(parse_command_result(raw, "ha_1", "hub"))
        self.assertIsNotNone(parse_command_result(accepted, "ha_1", "hub"))
        self.assertIsNotNone(parse_command_result(raw, "ha_1", "preference"))
        self.assertIsNotNone(parse_command_result(already, "ha_1", "preference"))
        self.assertIsNone(parse_command_result(accepted, "ha_1", "preference"))


def _runtime(raw: dict | None = None) -> SmartThingsWebRuntime:
    runtime = SmartThingsWebRuntime.__new__(SmartThingsWebRuntime)
    runtime.inventory = parse_inventory(raw or _raw_inventory())
    runtime.location_id = "loc_001"
    return runtime


class DeviceReadParseTests(unittest.TestCase):
    def test_keeps_documented_fields_only(self) -> None:
        from smartthings_web import bridge_client

        parsed = bridge_client._parse_device_read(
            {"schemaVersion": 1, "deviceId": "dev_001", "events": [
                {"time": "t", "attribute": "switch", "value": "on", "deviceId": "raw", "extra": 1}, "bad"]},
            "dev_001", "events", bridge_client._HISTORY_KEYS,
        )
        self.assertEqual(parsed, [{"time": "t", "attribute": "switch", "value": "on"}])
        with self.assertRaises(bridge_client.BridgeClientError):
            bridge_client._parse_device_read({"schemaVersion": 1, "deviceId": "dev_002", "events": []},
                                             "dev_001", "events", bridge_client._HISTORY_KEYS)


class CatalogPowerTests(unittest.TestCase):
    def test_uncontrolled_power_uses_the_exact_catalog_pair(self) -> None:
        from smartthings_web.models import (
            BridgeCommandDescriptor, BridgeDevice, BridgeState, catalog_power_commands, uncontrolled_switch_state,
        )

        state = BridgeState("main", "identifier_sw", "switch", "off", None, None, capability_role="switch")

        def descriptor(command: str) -> BridgeCommandDescriptor:
            return BridgeCommandDescriptor("main", "identifier_sw", 1, command, (), "advanced", "state", command, "catalog")

        device = BridgeDevice("dev_001", "loc_001", None, "Plug", "zigbee", True,
                              states={state.key: state}, commands=(descriptor("on"), descriptor("off")))
        self.assertTrue(uncontrolled_switch_state(device, state))
        on, off = catalog_power_commands(device, state)
        self.assertEqual((on.command, off.command), ("on", "off"))
        only_on = BridgeDevice("dev_001", "loc_001", None, "Plug", "zigbee", True,
                               states={state.key: state}, commands=(descriptor("on"),))
        self.assertIsNone(catalog_power_commands(only_on, state))


class LocationAutomationMergeTests(unittest.TestCase):
    def test_a_part_not_read_yet_keeps_its_last_value(self) -> None:
        runtime = _runtime()
        merged = runtime.inventory
        latest = parse_inventory(_raw_inventory(6, [{"locationId": "loc_001", "rules": {"items": [
            {"id": "identifier_rule1", "name": "현관 조명", "enabled": False}]}}]))
        from smartthings_web import models

        result = models._merge_location_automations(
            merged.location_automations, latest.location_automations, {"loc_001"}, authoritative=True
        )["loc_001"]
        self.assertEqual(result.current_mode_id, "identifier_home")
        self.assertFalse(result.rules[0].enabled)
        gone = models._merge_location_automations(
            merged.location_automations, {}, set(), authoritative=True
        )
        self.assertEqual(gone, {})


class LocationAutomationEntityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.runtime = _runtime()
        self.client = SimpleNamespace(
            async_execute_command=AsyncMock(return_value=SimpleNamespace(status="confirmed", sequence=6)),
            async_get_inventory=AsyncMock(return_value=self.runtime.inventory),
        )
        self.runtime.client = self.client
        self.runtime.apply_inventory = lambda latest: True  # type: ignore[method-assign]

    def test_mode_select_shows_labels_and_sends_the_mode_id(self) -> None:
        select = SmartThingsWebLocationModeSelect(self.runtime)
        self.assertTrue(select.available)
        self.assertEqual(select.options, ["외출", "귀가"])
        self.assertEqual(select.current_option, "귀가")
        asyncio.run(select.async_select_option("외출"))
        self.client.async_execute_command.assert_awaited_once_with(
            target_type="location", target_id="loc_001", command="setMode", arguments=["identifier_away"]
        )

    def test_mode_select_is_unavailable_when_modes_cannot_be_set(self) -> None:
        raw = _raw_inventory()
        raw["locationAutomations"][0]["modes"]["canSet"] = False
        self.assertFalse(has_location_modes(_runtime(raw)))

    def test_rule_switch_and_button_send_rule_commands(self) -> None:
        rule = location_rules(self.runtime)[0]
        switch = SmartThingsWebRuleSwitch(self.runtime, rule)
        self.assertTrue(switch.is_on)
        self.assertFalse(switch._attr_entity_registry_enabled_default)
        asyncio.run(switch.async_turn_off())
        self.client.async_execute_command.assert_awaited_with(
            target_type="rule", target_id="identifier_rule1", command="disable", arguments=[]
        )
        button = SmartThingsWebRuleButton(self.runtime, rule)
        self.assertEqual(button._attr_translation_placeholders, {"rule": "현관 조명"})
        asyncio.run(button.async_press())
        self.client.async_execute_command.assert_awaited_with(
            target_type="rule", target_id="identifier_rule1", command="execute", arguments=[]
        )

    def test_rules_device_does_not_use_the_deprecated_parent_link(self) -> None:
        # Home Assistant 2026.12 reports via_device and stops accepting it in 2027.8.
        button = SmartThingsWebRuleButton(self.runtime, location_rules(self.runtime)[0])
        self.assertNotIn("via_device", button._attr_device_info)
        self.assertIn("identifiers", button._attr_device_info)

    def test_bridge_errors_become_home_assistant_errors(self) -> None:
        self.client.async_execute_command.side_effect = BridgeClientError("command_confirmation_timeout")
        select = SmartThingsWebLocationModeSelect(self.runtime)
        error_type = sys.modules["smartthings_web.location_automation"].HomeAssistantError
        with self.assertRaises(error_type):
            asyncio.run(select.async_select_option("외출"))


if __name__ == "__main__":
    unittest.main()
