"""SmartThings hub facts and Ping/Reboot actions."""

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
_exceptions = sys.modules.setdefault("homeassistant.exceptions", ModuleType("homeassistant.exceptions"))
if not hasattr(_exceptions, "HomeAssistantError"):
    _exceptions.HomeAssistantError = type("HomeAssistantError", (Exception,), {})  # type: ignore[attr-defined]

# Other platform tests leave a partial bridge_client stub behind; load the real one.
_stub_bridge_client = sys.modules.get("smartthings_web.bridge_client")
if _stub_bridge_client is not None and not hasattr(_stub_bridge_client, "parse_inventory"):
    sys.modules.pop("smartthings_web.bridge_client")
else:
    _stub_bridge_client = None
sys.modules.pop("smartthings_web.hub", None)

from smartthings_web.bridge_client import parse_inventory  # noqa: E402
from smartthings_web import hub as hub_module  # noqa: E402

if _stub_bridge_client is not None:
    sys.modules["smartthings_web.bridge_client"] = _stub_bridge_client


def _inventory(hub: dict | None) -> object:
    device = {"id": "dev_001", "locationId": "loc_001", "name": "Hub", "online": True, "states": []}
    if hub is not None:
        device["advanced"] = {"hub": hub}
    return parse_inventory({"schemaVersion": 1, "sequence": 1, "ready": True, "locations": [{"id": "loc_001", "name": "Home"}],
                            "rooms": [], "devices": [device], "scenes": []})


class HubInfoTests(unittest.TestCase):
    def test_parses_allowlisted_hub_facts(self) -> None:
        inventory = _inventory({
            "firmwareVersion": "000.057.00010", "hardwareType": "V3_HUB", "zigbeeChannel": 20,
            "zigbeeRadio": "ok", "zwaveRadio": "maybe", "availability": {"zigbee": "available", "thread": "bad value!"},
            "macAddress": "aa:bb:cc:dd:ee:ff",
        })
        info = hub_module.hub_info(inventory.devices["dev_001"])
        self.assertEqual(info.firmware_version, "000.057.00010")
        self.assertEqual(hub_module.hub_attributes(info), {
            "hardware_type": "V3_HUB", "zigbee_channel": 20, "zigbee_radio": "ok", "zigbee_availability": "available",
        })

    def test_non_hubs_have_no_hub_facts(self) -> None:
        self.assertIsNone(hub_module.hub_info(_inventory(None).devices["dev_001"]))
        self.assertIsNone(hub_module.hub_info(_inventory({"macAddress": "x"}).devices["dev_001"]))

    def test_actions_go_to_the_hub_target_once(self) -> None:
        client = SimpleNamespace(async_execute_command=AsyncMock())
        runtime = SimpleNamespace(client=client)
        asyncio.run(hub_module.async_hub_action(runtime, "dev_001", "reboot"))
        client.async_execute_command.assert_awaited_once_with(
            target_type="hub", target_id="dev_001", command="reboot", arguments=[]
        )
        client.async_execute_command.side_effect = hub_module.BridgeClientError("command_execution_failed")
        with self.assertRaises(hub_module.HomeAssistantError):
            asyncio.run(hub_module.async_hub_action(runtime, "dev_001", "ping"))
        with self.assertRaises(hub_module.HomeAssistantError):
            asyncio.run(hub_module.async_hub_action(runtime, "dev_001", "factoryReset"))


if __name__ == "__main__":
    unittest.main()
