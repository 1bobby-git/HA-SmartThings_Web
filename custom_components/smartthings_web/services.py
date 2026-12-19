"""Domain services for SmartThings Web."""

from __future__ import annotations

import json
from math import isfinite
import re
from typing import TYPE_CHECKING, Any

from homeassistant.core import HomeAssistant
import voluptuous as vol

if TYPE_CHECKING:
    from homeassistant.core import ServiceCall
else:
    ServiceCall = Any

from .bridge_client import BridgeClientError, bridge_error_message
from .const import (
    DOMAIN,
    SERVICE_EXECUTE_COMMAND,
    SERVICE_GET_DEVICE_HISTORY,
    SERVICE_GET_DEVICE_PREFERENCES,
    SERVICE_GET_LOCATION_INFO,
    SERVICE_LIST_COMMANDS,
    SERVICE_LIST_INSTALLED_APPS,
    SERVICE_RECONNECT_REALTIME,
    SERVICE_SET_DEVICE_PREFERENCE,
    SERVICE_REFRESH_DEVICE,
    SERVICE_RELOAD_INVENTORY,
    SERVICE_SPEAK,
    SERVICE_VEHICLE_HVAC_START,
)
from .vehicle import (
    HVAC_ROLE,
    build_hvac_remote_argument,
    vehicle_hvac_commands,
)


_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,160}$")
_DEVICE_ALIAS_PATTERN = re.compile(r"^dev_[A-Za-z0-9_-]{3,64}$")
_TARGET_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,160}$")
_CONTROL_CHARS_PATTERN = re.compile(r"[\u0000-\u001f\u007f]")
_MAX_ARGUMENT_DEPTH = 16
_MAX_ARGUMENT_NODES = 512
_MAX_ARGUMENT_BYTES = 8192

_TOKEN = vol.Match(_TOKEN_PATTERN)
_DEVICE_TARGET = vol.Match(_TARGET_PATTERN)


def _whole_seconds(minimum: int, maximum: int) -> Any:
    """Accept a whole number in range; reject bools, fractions and text.

    A validator must raise: returning ``vol.Invalid`` passed the Invalid object
    on as the timeout value.
    """

    def validate(value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise vol.Invalid("timeout")
        if isinstance(value, float) and (not isfinite(value) or not value.is_integer()):
            raise vol.Invalid("timeout")
        number = int(value)
        if not minimum <= number <= maximum:
            raise vol.Invalid("timeout")
        return number

    return validate


_TIMEOUT = _whole_seconds(1, 120)


def _phrase(value: Any) -> str:
    if not isinstance(value, str):
        raise vol.Invalid("phrase")
    if not value or len(value) > 1024 or _CONTROL_CHARS_PATTERN.search(value):
        raise vol.Invalid("phrase")
    return value


def _arguments(value: Any) -> list[Any]:
    if not isinstance(value, list) or len(value) > 16:
        raise vol.Invalid("arguments")
    nodes = [0]
    result = [_json_argument(item, depth=0, nodes=nodes) for item in value]
    try:
        if len(json.dumps(result, sort_keys=True, separators=(",", ":"))) > _MAX_ARGUMENT_BYTES:
            raise vol.Invalid("arguments")
    except (TypeError, ValueError) as err:
        raise vol.Invalid("arguments") from err
    return result


def _json_argument(value: Any, *, depth: int, nodes: list[int]) -> Any:
    nodes[0] += 1
    if depth > _MAX_ARGUMENT_DEPTH or nodes[0] > _MAX_ARGUMENT_NODES:
        raise vol.Invalid("arguments")
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, float) and isfinite(value):
        return value
    if isinstance(value, str):
        if len(value) > 2048 or _CONTROL_CHARS_PATTERN.search(value):
            raise vol.Invalid("arguments")
        return value
    if isinstance(value, list):
        if len(value) > 64:
            raise vol.Invalid("arguments")
        return [_json_argument(item, depth=depth + 1, nodes=nodes) for item in value]
    if isinstance(value, dict):
        if len(value) > 64:
            raise vol.Invalid("arguments")
        result: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str) or not key or len(key) > 160:
                raise vol.Invalid("arguments")
            result[key] = _json_argument(item, depth=depth + 1, nodes=nodes)
        return result
    raise vol.Invalid("arguments")

EXECUTE_COMMAND_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Required("component", default="main"): _TOKEN,
        vol.Required("capability"): _TOKEN,
        vol.Required("command"): _TOKEN,
        vol.Optional("arguments", default=list): _arguments,
        vol.Optional("confirm", default=True): bool,
        vol.Optional("timeout", default=30): _TIMEOUT,
    },
    extra=vol.PREVENT_EXTRA,
)

REFRESH_DEVICE_SCHEMA = vol.Schema(
    {vol.Required("device_id"): _DEVICE_TARGET}, extra=vol.PREVENT_EXTRA
)
DEVICE_HISTORY_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Optional("limit", default=20): _whole_seconds(1, 20),
    },
    extra=vol.PREVENT_EXTRA,
)
def _preference_value(value: Any) -> str | int | float | bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and isfinite(value):
        return int(value) if isinstance(value, float) and value.is_integer() and abs(value) < 2**53 else value
    if isinstance(value, str) and len(value) <= 1024 and not _CONTROL_CHARS_PATTERN.search(value):
        return value
    raise vol.Invalid("value")


SET_DEVICE_PREFERENCE_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Required("name"): vol.Match(r"^[A-Za-z0-9_.:-]{1,128}$"),
        vol.Required("value"): _preference_value,
    },
    extra=vol.PREVENT_EXTRA,
)
DEVICE_PREFERENCES_SCHEMA = vol.Schema(
    {vol.Required("device_id"): _DEVICE_TARGET}, extra=vol.PREVENT_EXTRA
)
LIST_COMMANDS_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Optional("component"): _TOKEN,
        vol.Optional("capability"): _TOKEN,
    },
    extra=vol.PREVENT_EXTRA,
)
SPEAK_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Required("phrase"): _phrase,
        vol.Optional("timeout", default=30): _TIMEOUT,
    },
    extra=vol.PREVENT_EXTRA,
)
VEHICLE_HVAC_START_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): _DEVICE_TARGET,
        vol.Optional("duration"): _whole_seconds(0, 100),
        vol.Optional("temperature"): vol.All(vol.Coerce(float), vol.Range(min=-460, max=10000)),
        vol.Optional("temperature_unit", default="C"): vol.In(["C", "F"]),
        vol.Optional("defog"): vol.In(["on", "off"]),
        vol.Optional("timeout", default=60): _TIMEOUT,
    },
    extra=vol.PREVENT_EXTRA,
)
EMPTY_SCHEMA = vol.Schema({}, extra=vol.PREVENT_EXTRA)


async def async_setup_services(hass: HomeAssistant) -> None:
    """Register SmartThings Web services once per Home Assistant process."""
    services = getattr(hass, "services", None)
    if services is None:
        return
    has_service = getattr(services, "has_service", None)
    register = getattr(services, "async_register", None)
    if callable(register):
        registrations = (
            (
                SERVICE_EXECUTE_COMMAND,
                async_handle_execute_command,
                EXECUTE_COMMAND_SCHEMA,
            ),
            (
                SERVICE_GET_DEVICE_HISTORY,
                async_handle_get_device_history,
                DEVICE_HISTORY_SCHEMA,
            ),
            (
                SERVICE_GET_DEVICE_PREFERENCES,
                async_handle_get_device_preferences,
                DEVICE_PREFERENCES_SCHEMA,
            ),
            (
                SERVICE_SET_DEVICE_PREFERENCE,
                async_handle_set_device_preference,
                SET_DEVICE_PREFERENCE_SCHEMA,
            ),
            (
                SERVICE_GET_LOCATION_INFO,
                async_handle_get_location_info,
                EMPTY_SCHEMA,
            ),
            (
                SERVICE_LIST_INSTALLED_APPS,
                async_handle_list_installed_apps,
                EMPTY_SCHEMA,
            ),
            (
                SERVICE_LIST_COMMANDS,
                async_handle_list_commands,
                LIST_COMMANDS_SCHEMA,
            ),
            (
                SERVICE_SPEAK,
                async_handle_speak,
                SPEAK_SCHEMA,
            ),
            (
                SERVICE_VEHICLE_HVAC_START,
                async_handle_vehicle_hvac_start,
                VEHICLE_HVAC_START_SCHEMA,
            ),
            (
                SERVICE_RELOAD_INVENTORY,
                async_handle_reload_inventory,
                EMPTY_SCHEMA,
            ),
            (
                SERVICE_REFRESH_DEVICE,
                async_handle_refresh_device,
                REFRESH_DEVICE_SCHEMA,
            ),
            (
                SERVICE_RECONNECT_REALTIME,
                async_handle_reconnect_realtime,
                EMPTY_SCHEMA,
            ),
        )
        for service, handler, schema in registrations:
            if callable(has_service) and has_service(DOMAIN, service):
                continue
            kwargs: dict[str, Any] = {}
            if service in {
                SERVICE_LIST_COMMANDS,
                SERVICE_GET_DEVICE_HISTORY,
                SERVICE_GET_DEVICE_PREFERENCES,
                SERVICE_GET_LOCATION_INFO,
                SERVICE_LIST_INSTALLED_APPS,
            }:
                kwargs["supports_response"] = _supports_response_only()
            register(
                DOMAIN,
                service,
                _bind_service_handler(hass, handler),
                schema=schema,
                **kwargs,
            )


def _bind_service_handler(hass: HomeAssistant, handler: Any) -> Any:
    async def _service_handler(call: ServiceCall) -> Any:
        return await handler(hass, call)

    return _service_handler


async def async_handle_execute_command(hass: HomeAssistant, call: ServiceCall) -> None:
    """Route one validated device command to the owning config entry."""
    data: dict[str, Any] = dict(call.data)
    device_id = _bridge_alias_for_device(hass, data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    device = runtime.inventory.devices.get(device_id)
    component, capability = _resolve_command_target(
        device, data["component"], data["capability"], data["command"]
    )
    await _async_execute(
        runtime,
        "command",
        target_type="device",
        target_id=device_id,
        component=component,
        capability=capability,
        command=data["command"],
        arguments=list(data["arguments"]),
        require_advanced=True,
        confirm=data["confirm"],
        timeout=data["timeout"],
    )


def _resolve_command_target(
    device: Any, component: str, capability: str, command: str
) -> tuple[str, str]:
    """Map readable names (``main``, ``speechSynthesis``) to the Bridge aliases.

    The Bridge names components and capabilities with opaque ``identifier_``
    aliases, so the documented default ``component: main`` never matched a
    catalog entry. Aliases pass through unchanged; a readable name resolves
    only to exactly one catalog command, otherwise the Bridge decides.
    """
    descriptors = [
        descriptor
        for descriptor in getattr(device, "commands", ()) or ()
        if descriptor.command == command
    ]
    if not descriptors or (
        component.startswith("identifier_") and capability.startswith("identifier_")
    ):
        return component, capability
    folded_component = component.strip().lower()
    folded_capability = capability.strip().lower().replace(".", "")
    candidates = [
        descriptor
        for descriptor in descriptors
        if descriptor.component == component
        or (descriptor.component_role or "").strip().lower() == folded_component
    ]
    exact = [
        descriptor
        for descriptor in candidates
        if descriptor.capability == capability
        or (getattr(descriptor, "capability_role", None) or "").replace(".", "") == folded_capability
    ]
    if len(exact) == 1:
        return exact[0].component, exact[0].capability
    if not exact and not capability.startswith("identifier_") and len(candidates) == 1:
        # One command of that name on the component: the capability is unambiguous.
        return candidates[0].component, candidates[0].capability
    if len(exact) > 1 or len(candidates) > 1:
        _raise_service_error("command_control_ambiguous")
    return component, capability


def _raise_bridge_error(action: str, err: BridgeClientError) -> None:
    try:
        from homeassistant.exceptions import HomeAssistantError
    except ImportError:  # Minimal test environments do not ship Home Assistant.
        raise RuntimeError(bridge_error_message(action, err)) from err
    raise HomeAssistantError(bridge_error_message(action, err)) from err


async def _async_execute(runtime: Any, action: str, **kwargs: Any) -> None:
    """Send one command and turn Bridge failures into readable HA errors."""
    try:
        await runtime.client.async_execute_command(**kwargs)
    except BridgeClientError as err:
        try:
            from homeassistant.exceptions import HomeAssistantError
        except ImportError:  # Minimal test environments do not ship Home Assistant.
            raise RuntimeError(bridge_error_message(action, err)) from err
        raise HomeAssistantError(bridge_error_message(action, err)) from err


async def async_handle_list_commands(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Return the safe Advanced command catalog for one device."""
    device_id = _bridge_alias_for_device(hass, call.data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    catalog = await runtime.client.async_list_commands(device_id)
    commands = [
        command
        for command in catalog.commands
        if (
            ("component" not in call.data or command.component == call.data["component"])
            and ("capability" not in call.data or command.capability == call.data["capability"])
        )
    ]
    return {
        "device_id": catalog.device_id,
        "commands": [_command_descriptor_response(command) for command in commands],
        "omissions": dict(catalog.omissions),
    }


async def async_handle_get_device_history(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Return the newest SmartThings events of one device, read now from Advanced."""
    device_id = _bridge_alias_for_device(hass, call.data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    try:
        events = await runtime.client.async_get_device_history(device_id, call.data.get("limit", 20))
    except BridgeClientError as err:
        _raise_bridge_error("get_device_history", err)
    return {"device_id": device_id, "events": events}


async def async_handle_get_device_preferences(
    hass: HomeAssistant, call: ServiceCall
) -> dict[str, Any]:
    """Return one device's SmartThings settings (preferences), read now from Advanced."""
    device_id = _bridge_alias_for_device(hass, call.data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    try:
        preferences = await runtime.client.async_get_device_preferences(device_id)
    except BridgeClientError as err:
        _raise_bridge_error("get_device_preferences", err)
    return {"device_id": device_id, "preferences": preferences}


async def async_handle_set_device_preference(hass: HomeAssistant, call: ServiceCall) -> None:
    """Change one device setting the way the SmartThings app does, confirmed by reading it back."""
    device_id = _bridge_alias_for_device(hass, call.data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    await _async_execute(
        runtime, "set_device_preference",
        target_type="preference", target_id=device_id, command="set",
        arguments=[call.data["name"], call.data["value"]],
    )


def _location_runtimes(hass: HomeAssistant) -> list[Any]:
    """One runtime per configured SmartThings location."""
    runtimes: list[Any] = []
    seen: set[str] = set()
    for entry in hass.config_entries.async_entries(DOMAIN):
        runtime = getattr(entry, "runtime_data", None)
        location_id = getattr(runtime, "location_id", None)
        if runtime is None or getattr(runtime, "client", None) is None or not isinstance(location_id, str):
            continue
        if location_id in seen:
            continue
        seen.add(location_id)
        runtimes.append(runtime)
    return runtimes


async def async_handle_get_location_info(hass: HomeAssistant, _call: ServiceCall) -> dict[str, Any]:
    """Return each configured location's SmartThings details, read now."""
    locations = []
    for runtime in _location_runtimes(hass):
        try:
            info = await runtime.client.async_get_location_info(runtime.location_id)
        except BridgeClientError as err:
            _raise_bridge_error("get_location_info", err)
        locations.append({"location_id": runtime.location_id, **info})
    return {"locations": locations}


async def async_handle_list_installed_apps(hass: HomeAssistant, _call: ServiceCall) -> dict[str, Any]:
    """Return the SmartThings apps installed in each configured location, read now."""
    locations = []
    for runtime in _location_runtimes(hass):
        try:
            apps, truncated = await runtime.client.async_list_installed_apps(runtime.location_id)
        except BridgeClientError as err:
            _raise_bridge_error("list_installed_apps", err)
        locations.append({"location_id": runtime.location_id, "installed_apps": apps, "truncated": truncated})
    return {"locations": locations}


async def async_handle_speak(hass: HomeAssistant, call: ServiceCall) -> None:
    """Speak one phrase through a unique safe speechSynthesis.speak descriptor."""
    data: dict[str, Any] = dict(call.data)
    device_id = _bridge_alias_for_device(hass, data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    catalog = await runtime.client.async_list_commands(device_id)
    matches = [
        command
        for command in catalog.commands
        if (
            command.command == "speak"
            and (
                getattr(command, "capability_role", None) == "speechsynthesis"
                or command.capability == "speechSynthesis"
            )
        )
    ]
    if not matches:
        _raise_service_error("command_control_not_found")
    if len(matches) > 1:
        _raise_service_error("command_control_ambiguous")
    descriptor = matches[0]
    if (
        len(descriptor.arguments) != 1
        or descriptor.arguments[0].name != "phrase"
        or descriptor.arguments[0].schema.get("type") != "string"
    ):
        _raise_service_error("invalid_arguments")
    await _async_execute(
        runtime,
        "speak",
        target_type="device",
        target_id=device_id,
        component=descriptor.component,
        capability=descriptor.capability,
        command=descriptor.command,
        arguments=[data["phrase"]],
        require_advanced=True,
        confirm=False,
        timeout=data["timeout"],
    )


async def async_handle_vehicle_hvac_start(hass: HomeAssistant, call: ServiceCall) -> None:
    """Start a connected vehicle's remote climate with only the fields the car publishes."""
    data: dict[str, Any] = dict(call.data)
    device_id = _bridge_alias_for_device(hass, data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    device = runtime.inventory.devices.get(device_id)
    descriptor = vehicle_hvac_commands(device).get("on") if device is not None else None
    if descriptor is None or descriptor.capability_role != HVAC_ROLE:
        _raise_service_error("command_control_not_found")
    argument = build_hvac_remote_argument(
        descriptor.arguments[0].schema,
        duration=data.get("duration"),
        temperature=data.get("temperature"),
        temperature_unit=data.get("temperature_unit", "C"),
        defog=data.get("defog"),
    )
    if argument is None:
        _raise_service_error("invalid_arguments")
    await _async_execute(
        runtime,
        "vehicle climate",
        target_type="device",
        target_id=device_id,
        component=descriptor.component,
        capability=descriptor.capability,
        command=descriptor.command,
        arguments=[argument],
        require_advanced=True,
        confirm=False,
        timeout=data["timeout"],
    )


async def async_handle_reload_inventory(hass: HomeAssistant, _call: ServiceCall) -> None:
    """Reload Advanced inventory once for each loaded local client."""
    for client in _unique_clients(hass):
        await client.async_reload_inventory()


async def async_handle_reconnect_realtime(
    hass: HomeAssistant, _call: ServiceCall
) -> None:
    """Request one bounded realtime reconnect per loaded local client."""
    for client in _unique_clients(hass):
        await client.async_reconnect_realtime()


async def async_handle_refresh_device(hass: HomeAssistant, call: ServiceCall) -> None:
    """Execute the observed stateless refresh command for one device."""
    device_id = _bridge_alias_for_device(hass, call.data["device_id"])
    runtime = _runtime_for_device(hass, device_id)
    if runtime is None:
        _raise_device_not_found()
    device = runtime.inventory.devices[device_id]
    controls = getattr(device, "controls", {})
    refresh = next(
        (
            control
            for control in controls.values()
            if getattr(control, "command", None) == "refresh"
            or "refresh" in getattr(control, "commands", ())
        ),
        None,
    )
    if refresh is None:
        _raise_service_error("capability_not_found")
    await _async_execute(
        runtime,
        "refresh",
        target_type="device",
        target_id=device_id,
        component=refresh.component,
        capability=refresh.capability,
        command="refresh",
        arguments=[],
        control_id=refresh.control_id,
        control_label=refresh.label,
        confirm=False,
        timeout=30,
    )


def _runtime_for_device(hass: HomeAssistant, device_id: str) -> Any | None:
    for entry in hass.config_entries.async_entries(DOMAIN):
        runtime = getattr(entry, "runtime_data", None)
        devices = getattr(getattr(runtime, "inventory", None), "devices", {})
        if runtime is not None and device_id in devices and getattr(runtime, "client", None):
            return runtime
    return None


def _bridge_alias_for_device(hass: HomeAssistant, target: str) -> str:
    """Resolve a Bridge device alias from either dev_N or HA Device Registry ID."""
    if not isinstance(target, str) or not _TARGET_PATTERN.fullmatch(target):
        _raise_device_not_found()
    if _DEVICE_ALIAS_PATTERN.fullmatch(target):
        return target
    try:
        from homeassistant.helpers import device_registry as dr
    except ImportError:
        _raise_device_not_found()
    async_get = getattr(dr, "async_get", None)
    if not callable(async_get):
        _raise_device_not_found()
    registry = async_get(hass)
    entry = registry.async_get(target) if registry is not None else None
    if entry is None:
        _raise_device_not_found()
    matches = sorted(
        identifier[1]
        for identifier in getattr(entry, "identifiers", set())
        if (
            isinstance(identifier, tuple)
            and len(identifier) == 2
            and identifier[0] == DOMAIN
            and isinstance(identifier[1], str)
            and _DEVICE_ALIAS_PATTERN.fullmatch(identifier[1])
        )
    )
    if not matches:
        _raise_device_not_found()
    if len(matches) > 1:
        _raise_service_error("device_ambiguous")
    return matches[0]


def _command_descriptor_response(command: Any) -> dict[str, Any]:
    return {
        "component": command.component,
        "component_role": command.component_role,
        "capability": command.capability,
        "capability_role": getattr(command, "capability_role", None),
        "capability_version": command.capability_version,
        "command": command.command,
        "arguments": [
            {
                "name": argument.name,
                "required": argument.required,
                "sensitive": argument.sensitive,
                "schema": dict(argument.schema),
                **({"unit": argument.unit} if argument.unit else {}),
            }
            for argument in command.arguments
        ],
        "transport": command.transport,
        "confirmation": command.confirmation,
        "label": command.label,
        "label_source": command.label_source,
    }


def _supports_response_only() -> Any:
    try:
        from homeassistant.core import SupportsResponse
    except ImportError:
        return "only"
    return getattr(SupportsResponse, "ONLY", "only")


def _unique_clients(hass: HomeAssistant) -> list[Any]:
    clients: list[Any] = []
    seen: set[int] = set()
    for entry in hass.config_entries.async_entries(DOMAIN):
        client = getattr(getattr(entry, "runtime_data", None), "client", None)
        if client is None or id(client) in seen:
            continue
        seen.add(id(client))
        clients.append(client)
    return clients


def _raise_device_not_found() -> None:
    _raise_service_error("device_not_found")


def _raise_service_error(code: str) -> None:
    try:
        from homeassistant.exceptions import HomeAssistantError
    except ImportError:  # Minimal test environments do not ship Home Assistant.
        HomeAssistantError = RuntimeError
    raise HomeAssistantError(code)
