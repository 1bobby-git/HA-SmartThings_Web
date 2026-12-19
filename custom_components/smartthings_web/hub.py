"""SmartThings hub facts and actions (Ping, Reboot) for SmartThings Web.

Platform-free helpers; the entities live in sensor.py and button.py.
"""

from __future__ import annotations

from typing import Any

from homeassistant.exceptions import HomeAssistantError

from .bridge_client import BridgeClientError, bridge_error_message
from .models import BridgeDevice, BridgeHubInfo, SmartThingsWebRuntime


def hub_info(device: BridgeDevice | None) -> BridgeHubInfo | None:
    """Allowlisted hub facts, only present on SmartThings hubs."""
    advanced = getattr(device, "advanced", None) if device is not None else None
    return getattr(advanced, "hub", None)


def hub_attributes(info: BridgeHubInfo) -> dict[str, Any]:
    """Diagnostic attributes; absent facts are left out."""
    attributes: dict[str, Any] = {
        "hardware_type": info.hardware_type,
        "zigbee_channel": info.zigbee_channel,
        "zigbee_firmware": info.zigbee_firmware,
        "zigbee_radio": info.zigbee_radio,
        "zwave_region": info.zwave_region,
        "zwave_version": info.zwave_version,
        "zwave_radio": info.zwave_radio,
    }
    for protocol, availability in info.availability:
        attributes[f"{protocol}_availability"] = availability
    return {key: value for key, value in attributes.items() if value is not None}


async def async_hub_action(runtime: SmartThingsWebRuntime, device_id: str, command: str) -> None:
    """Send Ping or Reboot once; Bridge errors become readable HA errors."""
    if command not in {"ping", "reboot", "zwaveRepair"}:
        raise HomeAssistantError(f"Unsupported hub action: {command}")
    try:
        await runtime.client.async_execute_command(
            target_type="hub", target_id=device_id, command=command, arguments=[]
        )
    except BridgeClientError as err:
        action = {"ping": "Hub ping", "reboot": "Hub reboot"}.get(command, "Z-Wave repair")
        raise HomeAssistantError(bridge_error_message(action, err)) from err
