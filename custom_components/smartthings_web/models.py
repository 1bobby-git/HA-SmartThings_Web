"""Runtime models for SmartThings Web."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterable
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from math import isfinite
import logging
import re
from time import monotonic
from typing import Any, Literal
from urllib.parse import urlparse


_LOGGER = logging.getLogger(__name__)

# One broken entity can fail on every push; its traceback is needed once, not each time.
_LISTENER_ERROR_LOG_INTERVAL = 60.0


@dataclass
class BridgeState:
    """One current SmartThings attribute."""

    component: str
    capability: str
    attribute: str
    value: Any
    unit: str | None
    updated_at: str | None
    component_role: str | None = None
    capability_role: str | None = None
    command_read_verified: bool = False

    @property
    def key(self) -> tuple[str, str, str]:
        """Return the stable state key."""
        return (self.component, self.capability, self.attribute)


@dataclass
class BridgeDevicePresentation:
    """Allowlisted SmartThings presentation metadata from the device snapshot."""

    asset_type: str | None = None
    icon_url: str | None = None
    inactive_icon_url: str | None = None
    animation_url: str | None = None


@dataclass(frozen=True)
class BridgeHubInfo:
    """Allowlisted SmartThings hub facts (no serial, EUI, MAC, IP or Wi-Fi)."""

    firmware_version: str | None = None
    hardware_type: str | None = None
    zigbee_channel: int | None = None
    zigbee_firmware: str | None = None
    zwave_region: str | None = None
    zwave_version: str | None = None
    zigbee_radio: str | None = None
    zwave_radio: str | None = None
    availability: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class BridgeAdvancedDeviceMetadata:
    """Allowlisted Advanced identity metadata used for safe canonicalization."""

    owner_id: str | None = None
    parent_device_id: str | None = None
    execution_context: str | None = None
    linked_device_ids: tuple[str, ...] = ()
    sensor_categories: tuple[tuple[str, tuple[str, ...]], ...] = ()
    hub: BridgeHubInfo | None = None


@dataclass(frozen=True)
class BridgeCommandArgument:
    """One safe Advanced command argument definition."""

    name: str
    required: bool
    sensitive: bool
    schema: dict[str, Any]
    unit: str | None = None


@dataclass(frozen=True)
class BridgeCommandDescriptor:
    """One safe Advanced command descriptor exposed by the Bridge."""

    component: str
    capability: str
    capability_version: int
    command: str
    arguments: tuple[BridgeCommandArgument, ...]
    transport: str
    confirmation: str
    label: str
    label_source: str
    component_role: str | None = None
    capability_role: str | None = None


@dataclass(frozen=True)
class BridgeCommandOmission:
    """One omitted Advanced command record from the Bridge inventory."""

    component: str
    capability: str
    command: str | None
    reason: str


@dataclass
class BridgeDevice:
    """One Bridge device."""

    device_id: str
    location_id: str
    room_id: str | None
    name: str
    device_type: str | None
    online: bool
    presentation: BridgeDevicePresentation | None = None
    states: dict[tuple[str, str, str], BridgeState] = field(default_factory=dict)
    controls: dict[str, "BridgeControl"] = field(default_factory=dict)
    commands: tuple[BridgeCommandDescriptor, ...] = ()
    command_omissions: tuple[BridgeCommandOmission, ...] = ()
    advanced: BridgeAdvancedDeviceMetadata | None = None
    health_updated_at: str | None = None
    room_source: str | None = None


@dataclass(frozen=True)
class BridgeControl:
    """One normalized control discovered from SmartThings Web detail swatches."""

    control_id: str
    kind: str
    label: str | None
    component: str | None = None
    capability: str | None = None
    attribute: str | None = None
    commands: tuple[str, ...] = ()
    options: tuple[str, ...] = ()
    option_labels: dict[str, str] = field(default_factory=dict)
    option_commands: dict[str, str] = field(default_factory=dict)
    minimum: float | None = None
    maximum: float | None = None
    step: float | None = None
    transport: str | None = None


@dataclass(frozen=True)
class BridgeLocation:
    """One SmartThings location."""

    location_id: str
    name: str
    arm_state: str | None = None
    updated_at: str | None = None


@dataclass(frozen=True)
class BridgeScene:
    """One SmartThings scene."""

    scene_id: str
    location_id: str
    name: str
    updated_at: str | None = None


@dataclass(frozen=True)
class BridgeLocationMode:
    """One SmartThings location mode (Home, Away, Night...)."""

    mode_id: str
    name: str
    label: str


@dataclass(frozen=True)
class BridgeRule:
    """One visible SmartThings automation rule."""

    rule_id: str
    location_id: str
    name: str
    enabled: bool
    execution_location: str | None = None
    updated_at: str | None = None
    executed_at: str | None = None


@dataclass(frozen=True)
class BridgeLocationAutomation:
    """Modes and rules of one location; None means that part was not read yet."""

    location_id: str
    modes: tuple[BridgeLocationMode, ...] | None = None
    current_mode_id: str | None = None
    can_set_mode: bool = False
    rules: tuple[BridgeRule, ...] | None = None


@dataclass(frozen=True)
class BridgeImageUpdate:
    """One sanitized Bridge camera cache update."""

    sequence: int
    captured_at: str
    content_type: str


@dataclass
class BridgeInventory:
    """Current Bridge inventory."""

    sequence: int
    ready: bool
    bridge_version: str
    protocol_version: str
    locations: dict[str, BridgeLocation | str]
    rooms: dict[str, tuple[str, str]]
    devices: dict[str, BridgeDevice]
    scenes: dict[str, BridgeScene] = field(default_factory=dict)
    device_aliases: dict[str, str] = field(default_factory=dict)
    location_automations: dict[str, BridgeLocationAutomation] = field(default_factory=dict)
    light_plan_supported: bool = False
    light_latest_wins_supported: bool = False


@dataclass(frozen=True)
class BridgeCommandResult:
    """Verified result returned by the local Bridge command endpoint."""

    status: Literal["confirmed", "already_confirmed", "accepted_unconfirmed"]
    sequence: int
    confirmation: Literal[
        "device_event",
        "inventory_snapshot",
        "current_state",
        "security_arm_state_event",
        "advanced_read",
        "accepted_receipt",
    ]
    transport: Literal[
        "smartthings_web_ui", "advanced", "location_native", "internal", "dom"
    ] = "smartthings_web_ui"
    lifecycle: Literal[
        "CONFIRMED_BY_EVENT", "CONFIRMED_BY_STATUS", "ACCEPTED_UNCONFIRMED"
    ] = (
        "CONFIRMED_BY_EVENT"
    )


@dataclass(frozen=True)
class SuggestedObjectId:
    """The object ID one live entity suggested, and the names it came from."""

    object_id: str
    naming_inputs: tuple[str, str | None]


def registry_row_key(domain: object, unique_id: object) -> str:
    """Return one stable key for a registry row of this integration."""
    return f"{getattr(domain, 'value', domain)}|{unique_id}"


def device_naming_inputs(
    inventory: BridgeInventory, device: BridgeDevice
) -> tuple[str, str | None]:
    """Return the names a device's object IDs are built from."""
    room = inventory.rooms.get(device.room_id) if device.room_id else None
    return (
        device.name,
        room[1] if room is not None and room[0] == device.location_id else None,
    )


@dataclass
class SmartThingsWebRuntime:
    """Config-entry runtime state."""

    client: Any
    location_id: str
    inventory: BridgeInventory
    listeners: set[Callable[[], None]] = field(default_factory=set)
    state_listeners: dict[
        tuple[str, tuple[str, str, str]], set[Callable[[], None]]
    ] = field(default_factory=dict)
    device_listeners: dict[str, set[Callable[[], None]]] = field(default_factory=dict)
    automation_listeners: set[Callable[[], None]] = field(default_factory=set)
    image_updates: dict[str, BridgeImageUpdate] = field(default_factory=dict)
    listener_coalesce_ms: int = 0
    started_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    suggested_object_ids: dict[str, SuggestedObjectId] = field(default_factory=dict)
    entity_id_record: Any = None
    entity_id_store: Any = None
    _pending_listeners: set[Callable[[], None]] = field(
        default_factory=set, init=False, repr=False
    )
    # State listeners called in the current coalescing window; a further change
    # inside that window waits for its end instead of writing once per event.
    _recent_state_listeners: set[Callable[[], None]] = field(
        default_factory=set, init=False, repr=False
    )
    _listener_flush_handle: Any = field(default=None, init=False, repr=False)
    _listener_errors: dict[str, tuple[float, int]] = field(
        default_factory=dict, init=False, repr=False
    )

    def subscribe(self, listener: Callable[[], None]) -> Callable[[], None]:
        """Subscribe to state changes."""
        self.listeners.add(listener)

        def unsubscribe() -> None:
            self.listeners.discard(listener)
            self._discard_unsubscribed_listener(listener)

        return unsubscribe

    def subscribe_state(
        self,
        device_id: str,
        state_key: tuple[str, str, str],
        listener: Callable[[], None],
    ) -> Callable[[], None]:
        """Subscribe to one exact pushed device state."""
        key = (device_id, state_key)
        self.state_listeners.setdefault(key, set()).add(listener)
        return lambda: self._remove_scoped_listener(self.state_listeners, key, listener)

    def subscribe_device(
        self, device_id: str, listener: Callable[[], None]
    ) -> Callable[[], None]:
        """Subscribe to any pushed state or inventory change for one device."""
        self.device_listeners.setdefault(device_id, set()).add(listener)
        return lambda: self._remove_scoped_listener(
            self.device_listeners, device_id, listener
        )

    def subscribe_location_automation(
        self, listener: Callable[[], None]
    ) -> Callable[[], None]:
        """Subscribe to the current mode and rule values of the location.

        New or removed modes and rules are a discovery change and still reach
        the general listeners; a rule that merely ran does not wake them.
        """
        self.automation_listeners.add(listener)

        def unsubscribe() -> None:
            self.automation_listeners.discard(listener)
            self._discard_unsubscribed_listener(listener)

        return unsubscribe

    def remember_suggested_object_id(
        self, domain: str, unique_id: str, object_id: str, device: BridgeDevice
    ) -> None:
        """Remember which object ID a new entity asked Home Assistant for."""
        self.suggested_object_ids[registry_row_key(domain, unique_id)] = SuggestedObjectId(
            object_id, device_naming_inputs(self.inventory, device)
        )

    async def handle_event(self, event: dict[str, Any]) -> bool:
        """Apply one SSE event, resynchronizing on reconnects and gaps."""
        device_id = event.get("deviceId")
        canonical_id = self.inventory.device_aliases.get(device_id, device_id)
        if isinstance(device_id, str) and canonical_id != device_id:
            event = {**event, "deviceId": canonical_id}
        if event.get("type") == "image":
            return self.apply_image_event(event)
        if event.get("type") == "inventory":
            sequence = _event_sequence(event)
            if sequence is None or sequence <= self.inventory.sequence:
                return False
            applied = self.apply_device_health(event, device_id)
            if applied is not None:
                return applied
            return self.apply_inventory(await self.client.async_get_inventory())
        if event.get("type") != "state":
            return False
        sequence = _event_sequence(event)
        if sequence is None:
            return self.apply_inventory(await self.client.async_get_inventory())
        if sequence <= self.inventory.sequence:
            return False
        changed = False
        if sequence > self.inventory.sequence + 1:
            changed = self.apply_inventory(await self.client.async_get_inventory())
            if sequence <= self.inventory.sequence:
                return changed
            if sequence > self.inventory.sequence + 1:
                return changed
        if _state_event_for_other_location(self.inventory, self.location_id, event):
            # One Bridge serves every location, so each config entry sees the
            # other entries' state events. They only advance the shared sequence
            # (so this entry's next event is not mistaken for a gap); a device
            # moving between locations is announced by an inventory event.
            self.inventory.sequence = sequence
            return changed
        if _state_event_needs_inventory(self.inventory, event):
            changed = self.apply_inventory(await self.client.async_get_inventory()) or changed
            if sequence <= self.inventory.sequence:
                return changed
        return self.apply_state(event) or changed

    def apply_device_health(
        self,
        event: dict[str, Any],
        raw_device_id: Any,
    ) -> bool | None:
        """Apply one Bridge device health marker without refetching inventory.

        The marker carries everything a full fetch would change for that device.
        Return None when it cannot stand on its own (a sequence gap, an unknown or
        merged Cloud/Local device), so the caller falls back to a full fetch.
        """
        if event.get("change") != "device_health":
            return None
        inventory = self.inventory
        sequence = _event_sequence(event)
        online = event.get("online")
        health_updated_at = event.get("healthUpdatedAt")
        if (
            sequence is None
            or sequence != inventory.sequence + 1
            or not inventory.ready
            or not isinstance(raw_device_id, str)
            or raw_device_id in inventory.device_aliases
            or raw_device_id in inventory.device_aliases.values()
            or not isinstance(online, bool)
            or not isinstance(health_updated_at, str)
            or not 0 < len(health_updated_at) <= 64
        ):
            return None
        device = inventory.devices.get(raw_device_id)
        if device is None:
            return None
        inventory.sequence = sequence
        if device.online == online and device.health_updated_at == health_updated_at:
            return False
        inventory.devices[raw_device_id] = replace(
            device,
            online=online,
            health_updated_at=health_updated_at,
        )
        if device.online == online:
            return False
        # Same listeners as a full inventory apply: availability touches every
        # entity of the device, while discovery does not depend on online.
        self._notify_listeners(
            device_ids={raw_device_id},
            state_keys={(raw_device_id, key) for key in device.states},
            notify_global=False,
        )
        return True

    def apply_image_event(self, event: dict[str, Any]) -> bool:
        """Apply one sanitized camera cache update from the Bridge."""
        update = parse_image_update(event)
        device_id = event.get("deviceId")
        if update is None or not isinstance(device_id, str):
            return False
        device = self.inventory.devices.get(device_id)
        if device is None or device.location_id != self.location_id:
            return False
        current = self.image_updates.get(device_id)
        if current is not None and not _image_update_is_newer(update, current):
            return False
        self.image_updates[device_id] = update
        self._notify_listeners(device_ids={device_id}, notify_global=False)
        return True

    def apply_reconnect_inventory(self, latest: BridgeInventory) -> bool:
        """Apply the first fetched inventory of a new SSE connection epoch."""
        return self._apply_inventory(latest, allow_sequence_reset=True)

    def apply_inventory(self, latest: BridgeInventory) -> bool:
        """Atomically merge the newest full or partial Bridge inventory."""
        return self._apply_inventory(latest, allow_sequence_reset=False)

    def _apply_inventory(
        self,
        latest: BridgeInventory,
        *,
        allow_sequence_reset: bool,
    ) -> bool:
        """Atomically merge the newest full or partial Bridge inventory.

        The result reuses unchanged objects of the inventory it replaces, which
        also makes the comparisons below cheap. It never shares a mutable object
        with ``latest``, which belongs to the caller.
        """
        current = self.inventory
        if not allow_sequence_reset and latest.sequence < current.sequence:
            return False
        authoritative = latest.ready and (
            allow_sequence_reset or latest.sequence > current.sequence
        )
        preserve_selected_location = (
            authoritative
            and allow_sequence_reset
            and self.location_id in latest.locations
            and any(
                device.location_id == self.location_id
                for device in current.devices.values()
            )
            and not any(
                device.location_id == self.location_id
                for device in latest.devices.values()
            )
        )
        if authoritative:
            devices = (
                {
                    device_id: _carry_over_device(device)
                    for device_id, device in current.devices.items()
                    if device.location_id == self.location_id
                }
                if preserve_selected_location
                else {}
            )
        else:
            devices = {
                device_id: _carry_over_device(device)
                for device_id, device in current.devices.items()
            }
        for device_id, latest_device in latest.devices.items():
            existing = current.devices.get(device_id)
            if existing is None:
                devices[device_id] = deepcopy(latest_device)
                continue
            states = {} if authoritative else dict(existing.states)
            for key, candidate in latest_device.states.items():
                present = existing.states.get(key)
                verified_light_read = (
                    authoritative and latest.light_latest_wins_supported
                    and candidate.command_read_verified
                    and candidate.attribute in {"switch", "level", "hue", "saturation", "colorTemperature", "colorMode"}
                    and present is not None
                    and candidate.updated_at == present.updated_at
                    and latest_device.location_id == existing.location_id
                )
                if present is None or _state_is_newer(candidate, present) or verified_light_read:
                    states[key] = _copy_state(candidate)
                elif authoritative:
                    states[key] = present
            devices[device_id] = BridgeDevice(
                device_id=latest_device.device_id,
                location_id=latest_device.location_id,
                room_id=latest_device.room_id,
                room_source=latest_device.room_source,
                name=latest_device.name,
                device_type=latest_device.device_type,
                online=latest_device.online,
                presentation=latest_device.presentation,
                states=states,
                controls=(
                    _keep_equal(existing.controls, latest_device.controls)
                    if authoritative
                    else {**existing.controls, **latest_device.controls}
                ),
                commands=_keep_equal(existing.commands, latest_device.commands),
                command_omissions=_keep_equal(
                    existing.command_omissions, latest_device.command_omissions
                ),
                advanced=(
                    _keep_equal(existing.advanced, latest_device.advanced)
                    if latest_device.advanced is not None
                    else existing.advanced
                ),
                health_updated_at=(
                    latest_device.health_updated_at
                    if latest_device.health_updated_at is not None
                    else existing.health_updated_at
                ),
            )
        merged = BridgeInventory(
            sequence=latest.sequence if allow_sequence_reset else max(current.sequence, latest.sequence),
            ready=latest.ready,
            bridge_version=latest.bridge_version,
            protocol_version=latest.protocol_version,
            light_plan_supported=latest.light_plan_supported,
            light_latest_wins_supported=latest.light_latest_wins_supported,
            locations=(
                _merge_locations(
                    {
                        location_id: location
                        for location_id, location in current.locations.items()
                        if location_id in latest.locations
                    },
                    latest.locations,
                )
                if authoritative
                else _merge_locations(current.locations, latest.locations)
            ),
            rooms=(
                {
                    **{
                        room_id: room
                        for room_id, room in current.rooms.items()
                        if preserve_selected_location
                        and room[0] == self.location_id
                    },
                    **latest.rooms,
                }
                if authoritative
                else {**current.rooms, **latest.rooms}
            ),
            devices=devices,
            scenes=(
                _merge_scenes(
                    {
                        scene_id: scene
                        for scene_id, scene in current.scenes.items()
                        if scene_id in latest.scenes
                        or (
                            preserve_selected_location
                            and scene.location_id == self.location_id
                        )
                    },
                    latest.scenes,
                )
                if authoritative
                else _merge_scenes(current.scenes, latest.scenes)
            ),
            device_aliases=_merge_device_aliases(
                current.device_aliases,
                latest.device_aliases,
                devices,
                authoritative=authoritative,
            ),
            location_automations=_merge_location_automations(
                current.location_automations,
                latest.location_automations,
                set(latest.locations),
                authoritative=authoritative,
            ),
        )
        if merged == current:
            return False
        changed_device_ids, changed_state_keys = _inventory_visible_changes(
            current, merged
        )
        notify_global = not _inventory_discovery_payload_equal(current, merged)
        notify_automation = current.location_automations != merged.location_automations
        self.inventory = merged
        if not (
            changed_device_ids or changed_state_keys or notify_global or notify_automation
        ):
            return False
        self._notify_listeners(
            device_ids=changed_device_ids,
            state_keys=changed_state_keys,
            notify_global=notify_global,
            notify_automation=notify_automation,
        )
        return True

    def apply_state(self, event: dict[str, Any]) -> bool:
        """Apply one push state event."""
        device_id = event.get("deviceId")
        raw = event.get("state")
        if not isinstance(device_id, str) or not isinstance(raw, dict):
            return False
        device = self.inventory.devices.get(device_id)
        if device is None or device.location_id != self.location_id:
            return False
        state = parse_state(raw)
        if state is None:
            return False
        sequence = _event_sequence(event)
        if sequence is None or sequence <= self.inventory.sequence:
            return False
        current = device.states.get(state.key)
        new_state_key = current is None
        value_became_available = (
            current is not None
            and not state_has_entity_value(current)
            and state_has_entity_value(state)
        )
        repeated_event = (
            current is not None
            and state.attribute in EVENT_ATTRIBUTES
            and _timestamp(state.updated_at) == _timestamp(current.updated_at)
        )
        verified_light_read = (
            self.inventory.light_latest_wins_supported and state.command_read_verified
            and state.attribute in {"switch", "level", "hue", "saturation", "colorTemperature", "colorMode"}
            and current is not None and state.updated_at == current.updated_at
            and event.get("state", {}).get("source") == "COMMAND_STATUS_RECHECK"
        )
        if current is not None and not _state_is_newer(state, current) and not repeated_event and not verified_light_read:
            return False
        semantic_duplicate = (
            current is not None
            and state.attribute not in EVENT_ATTRIBUTES | {"signalMetrics"}
            and _state_payload_equal(current, state)
        )
        self.inventory.sequence = sequence
        device.states[state.key] = state
        if semantic_duplicate:
            return False
        self._notify_listeners(
            device_ids={device_id},
            state_keys={(device_id, state.key)},
            notify_global=(
                new_state_key
                or value_became_available
                or state.attribute in DEVICE_REGISTRY_ATTRIBUTES
            ),
            immediate=state.attribute in EVENT_ATTRIBUTES,
            leading_state=True,
        )
        return True

    def _notify_listeners(
        self,
        *,
        device_ids: set[str] | None = None,
        state_keys: set[tuple[str, tuple[str, str, str]]] | None = None,
        notify_global: bool = True,
        notify_automation: bool = False,
        immediate: bool = False,
        leading_state: bool = False,
    ) -> None:
        listeners = set(self.listeners) if notify_global else set()
        if notify_automation or (notify_global and device_ids is None):
            listeners.update(self.automation_listeners)
        # Entities that show exactly the changed state, and nothing else.
        exact: set[Callable[[], None]] = set()
        if device_ids is None:
            for scoped in self.device_listeners.values():
                listeners.update(scoped)
            for scoped in self.state_listeners.values():
                listeners.update(scoped)
        else:
            for device_id in device_ids:
                listeners.update(self.device_listeners.get(device_id, ()))
            if state_keys is None:
                for (device_id, _state_key), scoped in self.state_listeners.items():
                    if device_id in device_ids:
                        listeners.update(scoped)
            else:
                for key in state_keys:
                    exact.update(self.state_listeners.get(key, ()))
                exact -= listeners
                listeners |= exact
        if not listeners:
            return
        if immediate or self.listener_coalesce_ms <= 0:
            # This callback observes the latest state now. Do not deliver it
            # again from an older delayed batch, especially for button events.
            self._pending_listeners.difference_update(listeners)
            self._cancel_empty_listener_flush()
            self._dispatch_listeners(listeners)
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._dispatch_listeners(listeners)
            return
        # An entity backed by one state has nothing to wait for: write its first
        # change now and batch only what follows within the window. Entities that
        # combine several states keep the batch, so they never show half of one.
        first = (
            exact - self._recent_state_listeners - self._pending_listeners
            if leading_state
            else set()
        )
        self._recent_state_listeners |= first
        self._pending_listeners |= listeners - first
        self._arm_listener_flush(loop)
        self._dispatch_listeners(first)

    def _arm_listener_flush(self, loop: asyncio.AbstractEventLoop) -> None:
        if self._listener_flush_handle is None:
            self._listener_flush_handle = loop.call_later(
                max(1, self.listener_coalesce_ms) / 1000,
                self._flush_pending_listeners,
            )

    def _flush_pending_listeners(self) -> None:
        self._listener_flush_handle = None
        listeners = set(self._pending_listeners)
        self._pending_listeners.clear()
        # What is written now starts the next window for the same listeners.
        self._recent_state_listeners = set(listeners)
        if listeners:
            try:
                self._arm_listener_flush(asyncio.get_running_loop())
            except RuntimeError:
                self._recent_state_listeners.clear()
        self._dispatch_listeners(listeners)

    def _dispatch_listeners(self, listeners: set[Callable[[], None]]) -> None:
        for listener in tuple(listeners):
            try:
                listener()
            except Exception as err:  # noqa: BLE001 - one HA entity must not break the push loop
                self._log_listener_failure(listener, err)

    def _log_listener_failure(
        self, listener: Callable[[], None], err: Exception
    ) -> None:
        """Log one traceback per kind of listener, error and interval, with a count."""
        name = getattr(listener, "__qualname__", type(listener).__name__)
        kind = f"{name}:{type(err).__name__}"
        owner = getattr(listener, "__self__", None)
        if owner is not None:
            kind = f"{type(owner).__name__}.{kind}"
        now = monotonic()
        last, suppressed = self._listener_errors.get(kind, (None, 0))
        if last is not None and now - last < _LISTENER_ERROR_LOG_INTERVAL:
            self._listener_errors[kind] = (last, suppressed + 1)
            return
        self._listener_errors[kind] = (now, 0)
        _LOGGER.exception(
            "runtime_listener_failed%s",
            f":suppressed_{suppressed}" if suppressed else "",
        )

    def _remove_scoped_listener(
        self,
        listeners: dict[Any, set[Callable[[], None]]],
        key: Any,
        listener: Callable[[], None],
    ) -> None:
        scoped = listeners.get(key)
        if scoped is not None:
            scoped.discard(listener)
            if not scoped:
                listeners.pop(key, None)
        self._discard_unsubscribed_listener(listener)

    def _discard_unsubscribed_listener(self, listener: Callable[[], None]) -> None:
        """Drop queued callbacks only after their last subscription is removed."""
        if listener in self.listeners or listener in self.automation_listeners:
            return
        if any(listener in scoped for scoped in self.state_listeners.values()):
            return
        if any(listener in scoped for scoped in self.device_listeners.values()):
            return
        self._pending_listeners.discard(listener)
        self._recent_state_listeners.discard(listener)
        self._cancel_empty_listener_flush()

    def _cancel_empty_listener_flush(self) -> None:
        """Release a timer when no delayed or recently called listeners remain."""
        if (
            not self._pending_listeners
            and not self._recent_state_listeners
            and self._listener_flush_handle is not None
        ):
            self._listener_flush_handle.cancel()
            self._listener_flush_handle = None


ControlKind = Literal["switch", "light"]

BINARY_ATTRIBUTES = frozenset(
    {
        "acceleration",
        "carbonMonoxide",
        "contact",
        "doorState",
        "filterStatus",
        "gas",
        "motion",
        "occupancy",
        "presence",
        "smoke",
        "sound",
        "tamper",
        "water",
    }
)

EVENT_ATTRIBUTES = frozenset({"button"})

FIRMWARE_ATTRIBUTES = frozenset(
    {
        "availableVersion",
        "currentVersion",
        "lastUpdateStatus",
        "lastUpdateStatusReason",
        "lastUpdateTime",
        "state",
        "updateAvailable",
    }
)

DEVICE_REGISTRY_ATTRIBUTES = frozenset(
    {
        "currentVersion",
        "mnhw",
        "mnfv",
        "mnmn",
        "mnmo",
        "model",
        "modelCode",
        "txicDeviceFwVer",
    }
)


def control_kind(device: BridgeDevice, switch_state: BridgeState) -> ControlKind | None:
    """Classify only verified, safe switch-shaped controls."""
    if switch_state.attribute != "switch":
        return None
    if is_media_device(device) or is_fan_device(device):
        return None
    if is_readonly_appliance_switch(device):
        return None
    toggle = toggle_control_for_state(device, switch_state)
    if (
        toggle is None
        or not safe_observed_control(toggle)
        or not safe_generic_toggle_control(toggle)
    ):
        return None
    attributes = {
        state.attribute
        for state in device.states.values()
        if state.component == switch_state.component
    }
    light_specific = (
        "colorTemperature" in attributes
        or "colorTemperatureRange" in attributes
        or {"hue", "saturation"}.issubset(attributes)
        or (
            "level" in attributes
            and light_scalar_control(device, switch_state.component, "level") is not None
        )
    )
    return "light" if light_specific else "switch"


LIGHT_SETTERS = {
    "level": "setLevel",
    "colorTemperature": "setColorTemperature",
    "hue": "setHue",
    "saturation": "setSaturation",
}


@dataclass(frozen=True)
class LightScalarControl:
    """A writable scalar with a verified exact state target, not a name guess."""

    state: BridgeState
    control: BridgeControl | None
    descriptor: BridgeCommandDescriptor | None
    minimum: float
    maximum: float
    step: float

    def convert(self, value: float) -> int | float:
        """Quantize to the reported command resolution and enforce its limits."""
        value = min(self.maximum, max(self.minimum, value))
        result = self.minimum + round((value - self.minimum) / self.step) * self.step
        result = round(min(self.maximum, max(self.minimum, result)), 4)
        return int(result) if float(result).is_integer() else result


def finite_number(value: Any) -> bool:
    """Exclude booleans, NaN and infinite or unsafe numeric values."""
    return type(value) in (int, float) and abs(value) <= 2**53 - 1 and isfinite(value)


def light_state(
    device: BridgeDevice | None, component: str, attribute: str
) -> BridgeState | None:
    """Never borrow a sibling component's state or select an ambiguous value."""
    if device is None:
        return None
    matches = [state for state in device.states.values()
               if state.component == component and state.attribute == attribute]
    return matches[0] if len(matches) == 1 else None


def light_scalar_control(
    device: BridgeDevice | None, component: str, attribute: str
) -> LightScalarControl | None:
    """Prefer Web sliders; fill missing ones using exact observed scalar setters."""
    if device is None or attribute not in LIGHT_SETTERS:
        return None
    bindings = []
    for state in device.states.values():
        if state.component != component or state.attribute != attribute:
            continue
        controls = [control for control in device.controls.values()
                    if control.kind == "slider"
                    and (control.component, control.capability, control.attribute) == state.key
                    and safe_observed_control(control)]
        native = [control for control in controls if control.transport != "advanced"]
        actions = [control for control in native if control.control_id.startswith("action:")]
        preferred = actions if len(actions) == 1 else native if native else controls
        control = preferred[0] if len(preferred) == 1 else None
        descriptor = None if control is not None else light_scalar_command(device, state)
        if control is None and descriptor is None:
            continue
        bounds = _light_bounds(device, state, control, descriptor)
        if bounds is not None:
            bindings.append(LightScalarControl(state, control, descriptor, *bounds))
    return bindings[0] if len(bindings) == 1 else None


def light_color_command(device: BridgeDevice | None, component: str) -> BridgeCommandDescriptor | None:
    """Find a verified joint color setter, not just capability-level scalar names."""
    from .color_schema import parse_color_schema

    hue = light_state(device, component, "hue")
    sat = light_state(device, component, "saturation")
    if device is None or hue is None or sat is None or hue.capability != sat.capability:
        return None
    candidates = [command for command in device.commands
                  if (command.component, command.capability, command.command)
                  == (component, hue.capability, "setColor")]
    if len(candidates) != 1:
        return None
    command = candidates[0]
    if (command.transport != "advanced" or command.confirmation != "state"
            or len(command.arguments) != 1 or not command.arguments[0].required
            or command.arguments[0].sensitive or parse_color_schema(command.arguments[0].schema) is None
            or any(omission.component == component and omission.capability == hue.capability
                   and omission.command in (None, "setColor") for omission in device.command_omissions)):
        return None
    safety = BridgeControl("catalog_color", "slider", command.label, component,
                           hue.capability, "hue", commands=("setColor",))
    return command if safe_observed_control(safety) else None


def light_scalar_command(device: BridgeDevice, state: BridgeState) -> BridgeCommandDescriptor | None:
    command_name = LIGHT_SETTERS[state.attribute]
    matches = [command for command in device.commands
               if (command.component, command.capability, command.command)
               == (state.component, state.capability, command_name)]
    if len(matches) != 1:
        return None
    command = matches[0]
    if (command.transport != "advanced" or command.confirmation != "state"
            or not command.arguments or not command.arguments[0].required
            or any(arg.sensitive for arg in command.arguments)
            or any(arg.required for arg in command.arguments[1:])):
        return None
    if any(omission.component == state.component and omission.capability == state.capability
           and omission.command in (None, command_name) for omission in device.command_omissions):
        return None
    schema = command.arguments[0].schema
    if (schema.get("type") not in {"integer", "number"} or "enum" in schema
            or not set(schema).issubset({"type", "minimum", "maximum"})):
        return None
    safety_control = BridgeControl("catalog_light", "slider", command.label,
                                  component=command.component, capability=command.capability,
                                  attribute=state.attribute, commands=(command.command,))
    return command if safe_observed_control(safety_control) else None


def _light_bounds(
    device: BridgeDevice, state: BridgeState, control: BridgeControl | None,
    descriptor: BridgeCommandDescriptor | None,
) -> tuple[float, float, float] | None:
    schema = descriptor.arguments[0].schema if descriptor else {}
    minimum = control.minimum if control else schema.get("minimum")
    maximum = control.maximum if control else schema.get("maximum")
    if any(value is not None and not finite_number(value) for value in (minimum, maximum)):
        return None
    if state.attribute == "colorTemperature":
        minimum = float(minimum) if minimum is not None else 1500.0
        maximum = float(maximum) if maximum is not None else 9000.0
    else:
        minimum = max(0.0, float(minimum)) if minimum is not None else 0.0
        maximum = min(100.0, float(maximum)) if maximum is not None else 100.0
    # Ranges belong to this exact capability, not another dimmer/temperature channel.
    ranges = [sibling.value for sibling in device.states.values()
              if sibling.component == state.component and sibling.capability == state.capability
              and sibling.attribute == f"{state.attribute}Range"]
    if len(ranges) > 1:
        return None
    if ranges:
        value = ranges[0]
        if isinstance(value, dict):
            low = value.get("minimum", value.get("min"))
            high = value.get("maximum", value.get("max"))
        elif isinstance(value, (list, tuple)) and len(value) == 2:
            low, high = value
        else:
            low = high = None
        if finite_number(low) and finite_number(high) and low < high:
            minimum, maximum = max(minimum, float(low)), min(maximum, float(high))
    step = control.step if control and control.step is not None else 1.0
    # Use whole native percentages unless an observed slider reports a finer step.
    # Some bulb drivers quantize hue/saturation even though the schema allows numbers.
    if (not finite_number(step) or step <= 0 or minimum >= maximum
            or (state.attribute == "colorTemperature" and minimum <= 0)):
        return None
    return minimum, maximum, float(step)


def toggle_control_for_state(
    device: BridgeDevice, state: BridgeState
) -> BridgeControl | None:
    """Return the unique exact toggle control backing one pushed state."""
    matches = [
        control
        for control in device.controls.values()
        if control.kind == "toggle"
        and control.component == state.component
        and control.capability == state.capability
        and control.attribute == state.attribute
    ]
    if len(matches) == 1:
        return matches[0]
    # Cake can describe the same physical toggle twice: once as the exact
    # device action and once as its detail-page swatch. The action identity is
    # deterministic and preserves the observed command directions. Prefer it
    # only when it is itself unique; unrelated duplicate swatches remain
    # fail-closed.
    action_matches = [
        control for control in matches if control.control_id.startswith("action:")
    ]
    if len(action_matches) == 1:
        return action_matches[0]
    advanced_matches = [
        control
        for control in matches
        if control.transport == "advanced" and control.control_id.startswith("advanced:")
    ]
    if len(advanced_matches) == 1 and _safe_advanced_catalog_toggle(
        advanced_matches[0]
    ):
        return advanced_matches[0]
    return None


def _safe_advanced_catalog_toggle(control: BridgeControl) -> bool:
    return (
        control.transport == "advanced"
        and control.control_id.startswith("advanced:")
        and safe_generic_toggle_control(control)
    )


def safe_generic_toggle_control(control: BridgeControl) -> bool:
    """Accept only a reversible observed toggle outside dangerous device classes."""
    if not safe_observed_control(control):
        return False
    values = {
        value.lower().replace("_", "").replace("-", "")
        for value in control.commands
    }
    return bool(values & {"on", "switchon", "enable", "enabled"}) and bool(
        values & {"off", "switchoff", "disable", "disabled"}
    )


def safe_observed_control(control: BridgeControl) -> bool:
    """Reject dangerous actuators regardless of compound or localized naming."""
    identity = " ".join(
        value
        for value in (
            control.control_id,
            control.capability,
            control.attribute,
            control.label,
            *control.commands,
            *control.option_commands.values(),
        )
        if value
    )
    return not _dangerous_control_text(identity)


def _dangerous_control_text(value: str) -> bool:
    separated = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", value).lower()
    tokens = [item for item in re.split(r"[^a-z0-9가-힣]+", separated) if item]
    if any(
        item in {"lock", "unlock", "valve", "door", "garage"}
        or re.fullmatch(r"(?:lock|unlock|valve|door|garage)\d*", item)
        for item in tokens
    ):
        return True
    compact = "".join(tokens)
    return bool(
        re.search(r"(?:door|lock|unlock|valve|garage)(?:state|control|command)", compact)
        or re.search(r"잠금|도어|차고|밸브|문\s*(?:열|닫)", value)
        or any(
            item in {"문", "현관문", "대문", "창문", "출입문", "방화문", "자동문"}
            for item in tokens
        )
    )


def entity_unique_id(device_id: str, state: BridgeState) -> str:
    """Return the stable entity identity without duplicating the attribute."""
    return "_".join((device_id, *state.key))


def disambiguated_state_names(
    items: Iterable[tuple[BridgeState, str]],
    *,
    all_states: Iterable[BridgeState] | None = None,
    main_presence_name: str | None = None,
) -> dict[tuple[str, str, str], str]:
    """Return explicit names only for states sharing the same display name."""
    grouped: dict[str, list[BridgeState]] = {}
    for state, name in items:
        grouped.setdefault(name, []).append(state)

    all_state_items = tuple(all_states) if all_states is not None else ()
    names: dict[tuple[str, str, str], str] = {}
    for base_name, states in grouped.items():
        if len(states) < 2:
            continue
        primary_component_name = (
            main_presence_name
            if all(state.attribute == "presence" for state in states)
            else None
        )
        component_role_hints = _unique_component_role_hints(
            all_state_items,
            main_component_name=primary_component_name,
        )
        ordered = sorted(states, key=lambda state: state.key)
        qualifiers = _unique_state_qualifiers(
            ordered,
            "component",
            component_role_hints=component_role_hints,
            main_component_name=primary_component_name,
        )
        if qualifiers is None:
            qualifiers = _unique_state_qualifiers(ordered, "capability")
        if qualifiers is None:
            for state in ordered:
                names[state.key] = base_name
            continue
        for state, qualifier in zip(ordered, qualifiers, strict=True):
            names[state.key] = f"{base_name} ({qualifier})"
    return names


WEB_CONTROL_LABELS_KO = {
    "device status": "장치 상태",
    "power": "전원",
    "yjswitchstatus": "장치 상태",
}


def switch_name_overrides(
    device: BridgeDevice,
) -> dict[tuple[str, str, str], str]:
    """Return Web-aligned names for safe switch channels on one device."""
    switch_states = [
        state
        for state in device.states.values()
        if control_kind(device, state) == "switch"
        and state.attribute == "switch"
    ]
    if not switch_states:
        return {}
    names: dict[tuple[str, str, str], str] = {}
    ordered = sorted(switch_states, key=lambda item: item.key)
    secondary_indexes = {
        state.key: index
        for index, state in enumerate(
            (
                item
                for item in ordered
                if not primary_switch_state(device, item)
            ),
            2,
        )
    }
    for state in ordered:
        control = toggle_control_for_state(device, state)
        label = _web_control_label_for_switch_state(device, state)
        if label is None:
            label = web_state_label(device, state)
        is_primary = primary_switch_state(device, state)
        if label == "전원" and not (
            is_primary or _main_power_switch_state(device, state)
        ):
            label = None
        if (
            label is None
            and is_primary
            and control is not None
            and control.transport != "advanced"
            and isinstance(control.label, str)
            and bool(control.label.strip())
            and _web_control_label(control.label) is None
        ):
            label = _readable_state_token(
                state.component_role or state.component, "component"
            )
        if label is None and is_primary:
            label = "전원"
        if label is None and not primary_switch_state(device, state):
            label = _readable_state_token(state.component_role or state.component, "component")
        if label is None and state.capability_role is not None:
            label = _readable_state_token(state.capability_role, "capability")
        if (
            label is None
            and (state.component_role or state.component).strip().lower() == "main"
        ):
            continue
        if label is None and state.key in secondary_indexes:
            label = f"스위치 {secondary_indexes[state.key]}"
        if label is not None:
            names[state.key] = label
    return _deduplicated_switch_names(ordered, names)


def _web_control_label_for_switch_state(
    device: BridgeDevice,
    state: BridgeState,
) -> str | None:
    labels = {
        label
        for control in device.controls.values()
        if control.kind == "toggle"
        and control.transport != "advanced"
        and control.component == state.component
        and control.capability == state.capability
        and control.attribute == state.attribute
        and safe_observed_control(control)
        for label in (_web_control_label(control.label),)
        if label is not None
    }
    return next(iter(labels)) if len(labels) == 1 else None


def web_state_label(device: BridgeDevice, state: BridgeState) -> str | None:
    """Return one exact safe label observed for a pushed SmartThings Web row."""
    matches = [
        control
        for control in device.controls.values()
        if control.component == state.component
        and control.capability == state.capability
        and control.attribute == state.attribute
        and safe_observed_control(control)
    ]
    web_labels = {
        label
        for control in matches
        if control.transport != "advanced"
        for label in (_web_control_label(control.label),)
        if label is not None
    }
    if len(web_labels) == 1:
        return next(iter(web_labels))
    if len(web_labels) > 1:
        return None

    generic_state_labels = {
        "active",
        "disabled",
        "enabled",
        "false",
        "inactive",
        "off",
        "on",
        "true",
        "꺼짐",
        "켜짐",
    }
    advanced_labels = {
        label
        for control in matches
        if control.transport == "advanced"
        and control.label.strip().casefold() not in generic_state_labels
        for label in (_web_control_label(control.label),)
        if label is not None
    }
    return next(iter(advanced_labels)) if len(advanced_labels) == 1 else None


def _deduplicated_switch_names(
    states: list[BridgeState],
    names: dict[tuple[str, str, str], str],
) -> dict[tuple[str, str, str], str]:
    grouped: dict[str, list[BridgeState]] = {}
    for state in states:
        label = names.get(state.key)
        if label is not None:
            grouped.setdefault(label, []).append(state)
    for label, siblings in grouped.items():
        if len(siblings) < 2:
            continue
        qualifiers = [
            _readable_state_token(state.capability_role or state.capability, "capability")
            or _readable_state_token(state.component_role or state.component, "component")
            for state in siblings
        ]
        if (
            all(qualifier is not None for qualifier in qualifiers)
            and len(set(qualifiers)) == len(siblings)
        ):
            for state, qualifier in zip(siblings, qualifiers, strict=True):
                names[state.key] = f"{label} ({qualifier})"
            continue
        # Opaque duplicate rows keep the exact Web label. Entity unique IDs
        # already distinguish them; fabricated "On 1"/"On 2" names do not.
        for state in siblings:
            names[state.key] = label
    return names


def secondary_switch_name_overrides(
    device: BridgeDevice,
) -> dict[tuple[str, str, str], str]:
    """Return legacy structural names for non-main switch migration repair."""
    secondary_switches = [
        state
        for state in device.states.values()
        if control_kind(device, state) == "switch"
        and state.attribute == "switch"
        and not primary_switch_state(device, state)
        and (state.component_role or state.component).strip().lower() != "main"
    ]
    names: dict[tuple[str, str, str], str] = {}
    for index, state in enumerate(sorted(secondary_switches, key=lambda item: item.key), 2):
        role_name = _readable_state_token(
            state.component_role or state.component,
            "component",
        )
        names[state.key] = role_name if role_name is not None else f"스위치 {index}"
    return names


def _localized_web_control_label(value: str | None) -> str | None:
    if not value:
        return None
    normalized = " ".join(value.strip().lower().replace("_", " ").replace("-", " ").split())
    return WEB_CONTROL_LABELS_KO.get(normalized) or WEB_CONTROL_LABELS_KO.get(
        normalized.replace(" ", "")
    )


def _web_control_label(value: str | None) -> str | None:
    localized = _localized_web_control_label(value)
    if localized is not None:
        return localized
    safe_name = _safe_role(value)
    return _readable_state_token(safe_name, "control") if safe_name else None


def primary_switch_state(device: BridgeDevice, state: BridgeState) -> bool:
    """Return whether this state is the device's canonical Web power switch."""
    if state.attribute != "switch":
        return False
    safe_switch_states = [
        item
        for item in device.states.values()
        if item.attribute == "switch" and control_kind(device, item) == "switch"
    ]
    main_power_states = [
        item
        for item in safe_switch_states
        if _main_power_switch_state(device, item, allow_identifier_component=True)
    ]
    if len(main_power_states) == 1:
        return main_power_states[0].key == state.key
    return len(safe_switch_states) == 1 and safe_switch_states[0].key == state.key


def _main_power_switch_state(
    device: BridgeDevice,
    state: BridgeState,
    *,
    allow_identifier_component: bool = False,
) -> bool:
    if state.attribute != "switch":
        return False
    if (state.component_role or state.component).strip().lower() != "main":
        if not allow_identifier_component:
            return False
        component = (state.component_role or state.component).strip().lower()
        if component != "switch" and not component.startswith("identifier_"):
            return False
    control = toggle_control_for_state(device, state)
    label = _localized_web_control_label(control.label if control else None)
    capability = state.capability.strip().lower()
    capability_power = capability == "switch" or capability.endswith("_switch")
    return capability_power or (allow_identifier_component and label == "전원")


def _unique_state_qualifiers(
    states: list[BridgeState],
    field_name: Literal["component", "capability"],
    *,
    component_role_hints: dict[str, str] | None = None,
    main_component_name: str | None = None,
) -> list[str] | None:
    qualifiers = [
        _readable_state_role(
            state,
            field_name,
            main_component_name=main_component_name,
        )
        or (
            component_role_hints.get(state.component)
            if field_name == "component" and component_role_hints is not None
            else None
        )
        or _readable_state_token(getattr(state, field_name), field_name)
        for state in states
    ]
    if any(qualifier is None for qualifier in qualifiers):
        return None
    readable = [qualifier for qualifier in qualifiers if qualifier is not None]
    return readable if len(set(readable)) == len(states) else None


def _unique_component_role_hints(
    states: Iterable[BridgeState],
    *,
    main_component_name: str | None = None,
) -> dict[str, str]:
    roles_by_component: dict[str, set[str]] = {}
    for state in states:
        role = _readable_state_role(
            state,
            "component",
            main_component_name=main_component_name,
        )
        if role is not None:
            roles_by_component.setdefault(state.component, set()).add(role)
    return {
        component: next(iter(roles))
        for component, roles in roles_by_component.items()
        if len(roles) == 1
    }


def _readable_state_role(
    state: BridgeState,
    field_name: Literal["component", "capability"],
    *,
    main_component_name: str | None = None,
) -> str | None:
    role = state.component_role if field_name == "component" else state.capability_role
    if (
        field_name == "component"
        and isinstance(role, str)
        and role.strip().lower() == "main"
        and main_component_name is not None
    ):
        safe_name = _safe_role(main_component_name)
        return _readable_state_token(safe_name, "location") if safe_name else None
    return _readable_state_token(role, field_name) if role else None


def _readable_state_token(value: str, field_name: str) -> str | None:
    normalized = value.strip()
    if not normalized or normalized.lower().startswith("identifier_"):
        return None
    if field_name == "component" and normalized.lower() == "main":
        return None
    role_name = STATE_ROLE_DISPLAY_NAMES.get(normalized.lower())
    if role_name is not None:
        return role_name
    normalized = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", normalized)
    normalized = re.sub(r"[_-]+", " ", normalized).strip()
    return normalized.title() or None


def _safe_role(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    if not normalized or len(normalized) > 80:
        return None
    if normalized.lower().startswith("identifier_"):
        return None
    if not re.fullmatch(r"[A-Za-z0-9가-힣 ._-]+", normalized):
        return None
    return normalized


def location_name(inventory: BridgeInventory, location_id: str) -> str:
    """Return a user-facing location name for old and new inventory shapes."""
    location = inventory.locations.get(location_id)
    if isinstance(location, BridgeLocation):
        return location.name
    if isinstance(location, str):
        return location
    return location_id


def location_arm_state(inventory: BridgeInventory, location_id: str) -> str | None:
    """Return the current SmartThings Home Monitor arm state if present."""
    location = inventory.locations.get(location_id)
    if isinstance(location, BridgeLocation):
        return location.arm_state
    return None


def location_unique_id(location_id: str, suffix: str) -> str:
    """Return a stable non-device unique ID."""
    return f"{location_id}_{suffix}"


def room_free_display_name(
    runtime: SmartThingsWebRuntime,
    device: BridgeDevice,
) -> str | None:
    """Preserve the SmartThings device name, including an exact room name.

    Room-prefix deduplication belongs only to generated entity object IDs.
    Replacing an exact room-name device with a type label loses the user's
    actual SmartThings name and can produce opaque collision IDs.
    """
    return None


def scene_unique_id(scene_id: str) -> str:
    """Return a stable scene unique ID."""
    return f"{scene_id}_scene"


def device_has_any_state(device: BridgeDevice, attributes: set[str]) -> bool:
    """Return whether a device exposes at least one of the requested attributes."""
    return any(state.attribute in attributes for state in device.states.values())


REFRESH_ATTRIBUTES = {
    "battery",
    "captureTime",
    "clip",
    "contact",
    "image",
    "imageTransferProgress",
    "lqi",
    "motion",
    "rssi",
    "signalMetrics",
    "stream",
}

IMAGE_ATTRIBUTES = {"captureTime", "clip", "image", "imageTransferProgress", "stream"}
SENSITIVE_IMAGE_ATTRIBUTES = {"image"}

CAMERA_DEVICE_TYPES = {
    "camera",
    "camera_security",
    "cctv",
    "security_camera",
}

CAMERA_IDENTITY_TERMS = {
    "camera",
    "cctv",
    "homecam",
    "security cam",
    "보안 카메라",
    "카메라",
    "홈캠",
}

MEDIA_ATTRIBUTES = {
    "audioTrackData",
    "mute",
    "playbackStatus",
    "supportedPlaybackCommands",
    "supportedTrackControlCommands",
    "volume",
}

MEDIA_DEVICE_TYPES = {
    "ai_speaker",
    "ai_speaker_lux_one",
    "audio",
    "av_receiver",
    "media_player",
    "soundbar",
    "speaker",
    "tv",
}

MEDIA_IDENTITY_TERMS = {
    "ai speaker",
    "audio",
    "galaxy home mini",
    "home mini",
    "media player",
    "soundbar",
    "speaker",
    "갤럭시 홈 미니",
    "미디어",
    "사운드바",
    "스피커",
    "홈 미니",
}

MEDIA_PLAYBACK_ATTRIBUTES = {
    "audioTrackData",
    "playbackStatus",
    "supportedPlaybackCommands",
    "supportedTrackControlCommands",
}

READ_ONLY_POWER_DEVICE_TYPES = {
    "clothing_care",
    "cooktop",
    "dishwasher",
    "dryer",
    "microwave",
    "washer",
}

NON_MEDIA_ACCESSORY_ASSET_TYPES = {
    "car",
    "smart_tag",
    "smart_tag_2",
}

STATE_ROLE_DISPLAY_NAMES = {
    "bixby": "빅스비",
    "cooler": "냉장실",
    "curdmaker": "숙성실",
    "cvroom": "맞춤보관실",
    "freezer": "냉동실",
    "fridge": "냉장실",
    "hca.main": "HCA",
    "icemaker": "제빙기",
    "icemaker-02": "보조 제빙기",
    "onedoor": "단일 도어",
    "pantry-01": "팬트리 1",
    "pantry-02": "팬트리 2",
    "refrigerator": "냉장고",
    "setup": "설정",
    "smartthings-findnode": "찾기 노드",
    "smartthings-hub": "스마트싱스 허브",
    "switch2": "스위치 2",
    "switch3": "스위치 3",
    "switch4": "스위치 4",
    "switch5": "스위치 5",
}

FAN_ATTRIBUTES = {
    "airPurifierMode",
    "fanMode",
    "fanSpeed",
    "supportedAcFanModes",
    "supportedAirPurifierModes",
    "supportedFanModes",
}

FAN_LEVEL_ATTRIBUTES = {"level"}

FAN_IDENTITY_TERMS = {
    "air conditioner",
    "air purifier",
    "airpurifier",
    "circulator",
    "fan",
    "purifier",
    "ventilator",
    "ventilation",
    "공기청정",
    "서큘레이터",
    "선풍기",
    "팬",
    "환풍",
}

COVER_ATTRIBUTES = {
    "shadeLevel",
    "supportedWindowShadeCommands",
    "windowShade",
}

CLIMATE_ATTRIBUTES = {
    "coolingSetpoint",
    "heatingSetpoint",
    "supportedThermostatModes",
    "targetTemperature",
    "temperature",
    "thermostatMode",
}

CLIMATE_MODE_ATTRIBUTES = {"supportedThermostatModes", "thermostatMode"}

SELECT_PRIMARY_DOMAIN_ATTRIBUTES = (
    COVER_ATTRIBUTES
    | CLIMATE_MODE_ATTRIBUTES
    | FAN_ATTRIBUTES
    | MEDIA_ATTRIBUTES
)


def is_refreshable_device(device: BridgeDevice) -> bool:
    """Return whether a device has state that maps to a refresh action."""
    return any(
        _is_observed_refresh_control(control) for control in device.controls.values()
    )


def _is_observed_refresh_control(control: BridgeControl) -> bool:
    if not safe_observed_control(control) or control.kind != "button":
        return False
    return _control_mentions(control, "refresh") and any(
        "refresh" == command.lower() for command in control.commands
    )


def is_image_device(device: BridgeDevice) -> bool:
    """Return whether pushed image state belongs to an actual camera device."""
    attributes = {state.attribute for state in device.states.values()}
    if not attributes & IMAGE_ATTRIBUTES:
        return False
    if _device_has_camera_identity(device):
        return True
    return bool(
        attributes & {"clip", "stream"}
        and attributes & {"captureTime", "image"}
    )


def is_media_device(device: BridgeDevice) -> bool:
    """Return whether a device has media-player state."""
    if _device_has_explicit_non_media_accessory_identity(device):
        return False
    if not (
        _device_has_audio_volume_evidence(device)
        and _device_has_audio_mute_evidence(device)
    ):
        return False
    return _device_has_media_identity(device) or _device_has_media_playback_evidence(
        device
    )


def is_fan_device(device: BridgeDevice) -> bool:
    """Return whether a device has fan or air-purifier state."""
    if device_has_any_state(device, FAN_ATTRIBUTES):
        return True
    if any(_control_has_fan_semantics(control) for control in device.controls.values()):
        return True
    return device_has_any_state(device, FAN_LEVEL_ATTRIBUTES) and _device_has_fan_identity(device)


def is_cover_device(device: BridgeDevice) -> bool:
    """Return whether a device has window shade state/control evidence."""
    if device_has_any_state(device, COVER_ATTRIBUTES):
        return True
    return any(
        control.kind in {"button", "slider", "enumerated"}
        and _control_mentions(control, "shade", "windowshade", "blind", "cover")
        for control in device.controls.values()
    )


def is_climate_device(device: BridgeDevice) -> bool:
    """Return whether a device has thermostat state/control evidence."""
    attributes = {state.attribute for state in device.states.values()}
    if "thermostatMode" in attributes and (
        "temperature" in attributes
        or "coolingSetpoint" in attributes
        or "heatingSetpoint" in attributes
        or "targetTemperature" in attributes
    ):
        return True
    return any(
        control.kind in {"enumerated", "slider"}
        and control.attribute in CLIMATE_ATTRIBUTES
        for control in device.controls.values()
    )


def number_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return slider controls discovered from detail swatches."""
    return [
        control
        for control in device.controls.values()
        if control.kind == "slider"
        and control.attribute is not None
        and (
            (control.minimum is not None and control.maximum is not None)
            or _slider_has_numeric_state(device, control)
        )
        and safe_observed_control(control)
        and not _slider_owned_by_richer_domain(device, control)
    ]


def number_control_for_state(
    device: BridgeDevice, state: BridgeState
) -> BridgeControl | None:
    """Return the unique exact observed slider mirroring one pushed state."""
    matches = [
        control
        for control in number_controls(device)
        if (control.component is None or control.component == state.component)
        and (control.capability is None or control.capability == state.capability)
        and control.attribute == state.attribute
    ]
    return matches[0] if len(matches) == 1 else None


def _slider_owned_by_richer_domain(
    device: BridgeDevice, control: BridgeControl
) -> bool:
    attribute = control.attribute
    if attribute == "volume" and is_media_device(device):
        return True
    if attribute == "shadeLevel" and is_cover_device(device):
        return True
    if attribute in {"coolingSetpoint", "heatingSetpoint", "targetTemperature"} and is_climate_device(device):
        return True
    if attribute not in {"colorTemperature", "level", "hue", "saturation"}:
        return False
    return any(
        state.attribute == "switch"
        and state.component == control.component
        and control_kind(device, state) == "light"
        and (toggle := toggle_control_for_state(device, state)) is not None
        and safe_observed_control(toggle)
        for state in device.states.values()
    )


def _slider_has_numeric_state(device: BridgeDevice, control: BridgeControl) -> bool:
    """Allow metadata-light sliders only when the pushed state is numeric."""
    return any(
        state.attribute == control.attribute
        and (control.component is None or state.component == control.component)
        and (control.capability is None or state.capability == control.capability)
        and isinstance(state.value, (int, float))
        and not isinstance(state.value, bool)
        for state in device.states.values()
    )


def cover_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return controls that can safely target a cover device."""
    return [
        control
        for control in device.controls.values()
        if control.kind in {"button", "slider", "enumerated"}
        and safe_observed_control(control)
        and (
            control.attribute in COVER_ATTRIBUTES
            or _control_mentions(control, "shade", "windowshade", "blind", "cover")
        )
    ]


def climate_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return controls that can safely target a climate device."""
    return [
        control
        for control in device.controls.values()
        if control.kind in {"enumerated", "slider"}
        and control.attribute in CLIMATE_ATTRIBUTES
        and safe_observed_control(control)
    ]


@dataclass(frozen=True)
class AirConditionerBinding:
    """Exact Advanced command bindings for one SmartThings air conditioner.

    Samsung and IR air conditioners report ``airConditionerMode`` and accept
    ``setAirConditionerMode`` instead of the thermostat capability. The detail
    page is not inspected once the Advanced power toggle exists, so modes,
    setpoint and fan speed are bound to catalog descriptors on the same
    component (and capability) as the pushed state they confirm against.
    """

    mode_state: BridgeState
    mode_command: BridgeCommandDescriptor
    power_state: BridgeState | None = None
    power_control: BridgeControl | None = None
    setpoint_state: BridgeState | None = None
    setpoint_command: BridgeCommandDescriptor | None = None
    fan_state: BridgeState | None = None
    fan_command: BridgeCommandDescriptor | None = None
    power_on_command: BridgeCommandDescriptor | None = None
    power_off_command: BridgeCommandDescriptor | None = None

    @property
    def has_power(self) -> bool:
        """Return whether HA can switch the unit on and off."""
        return self.power_control is not None or (
            self.power_on_command is not None and self.power_off_command is not None
        )


def air_conditioner_binding(device: BridgeDevice | None) -> AirConditionerBinding | None:
    """Return the air-conditioner bindings, or None unless every piece is exact."""
    if device is None or any(
        state.attribute == "thermostatMode" for state in device.states.values()
    ):
        return None
    mode_state = _air_conditioner_state(device, "airConditionerMode", None)
    if mode_state is None:
        return None
    mode_command = _air_conditioner_command(
        device, mode_state, "setAirConditionerMode", {"string"}
    )
    if mode_command is None:
        return None
    component = mode_state.component
    power_state = _air_conditioner_state(device, "switch", component)
    power_control = (
        toggle_control_for_state(device, power_state) if power_state is not None else None
    )
    if power_control is not None and not safe_observed_control(power_control):
        power_control = None
    power_on_command = power_off_command = None
    if power_state is not None and power_control is None:
        # The projected Advanced toggle needs an on/off value when the catalog
        # arrives; IR and system units can miss it, so fall back to the exact
        # zero-argument switch on/off descriptors of the same capability.
        power_on_command = _air_conditioner_power_command(device, power_state, "on")
        power_off_command = _air_conditioner_power_command(device, power_state, "off")
        if power_on_command is None or power_off_command is None:
            power_on_command = power_off_command = None
    if power_control is None and power_on_command is None:
        power_state = None
    setpoint_state = _air_conditioner_state(device, "coolingSetpoint", component)
    setpoint_command = (
        _air_conditioner_command(
            device, setpoint_state, "setCoolingSetpoint", {"integer", "number"}
        )
        if setpoint_state is not None
        else None
    )
    if setpoint_command is None:
        setpoint_state = None
    fan_state = _air_conditioner_state(device, "fanMode", component)
    fan_command = (
        _air_conditioner_command(device, fan_state, "setFanMode", {"string"})
        if fan_state is not None
        else None
    )
    if fan_command is None:
        fan_state = None
    return AirConditionerBinding(
        mode_state=mode_state,
        mode_command=mode_command,
        power_state=power_state,
        power_control=power_control,
        setpoint_state=setpoint_state,
        setpoint_command=setpoint_command,
        fan_state=fan_state,
        fan_command=fan_command,
        power_on_command=power_on_command,
        power_off_command=power_off_command,
    )


def _air_conditioner_power_command(
    device: BridgeDevice, state: BridgeState, command_name: str
) -> BridgeCommandDescriptor | None:
    """Return the one exact zero-argument switch command beside the power state."""
    matches = [
        command
        for command in device.commands
        if (command.component, command.capability, command.command)
        == (state.component, state.capability, command_name)
    ]
    if len(matches) != 1:
        return None
    command = matches[0]
    if (
        command.transport != "advanced"
        or command.confirmation != "state"
        or command.arguments
    ):
        return None
    if any(
        omission.component == state.component
        and omission.capability == state.capability
        and omission.command in (None, command_name)
        for omission in device.command_omissions
    ):
        return None
    return command


def air_conditioner_sibling(
    device: BridgeDevice | None, state: BridgeState, attribute: str
) -> BridgeState | None:
    """Return the one sibling attribute of the same component and capability."""
    if device is None:
        return None
    matches = [
        sibling
        for sibling in device.states.values()
        if sibling.component == state.component
        and sibling.capability == state.capability
        and sibling.attribute == attribute
    ]
    return matches[0] if len(matches) == 1 else None


def air_conditioner_component_state(
    device: BridgeDevice | None, component: str, attribute: str
) -> BridgeState | None:
    """Return the one state for an attribute on exactly this component."""
    if device is None:
        return None
    matches = [
        state
        for state in device.states.values()
        if state.component == component and state.attribute == attribute
    ]
    return matches[0] if len(matches) == 1 else None


def _air_conditioner_state(
    device: BridgeDevice, attribute: str, component: str | None
) -> BridgeState | None:
    states = [state for state in device.states.values() if state.attribute == attribute]
    if component is not None:
        states = [state for state in states if state.component == component]
        return states[0] if len(states) == 1 else None
    # Multi-component units (for example Samsung RAC component "1") repeat the
    # attribute with null values. The main component is the controllable unit.
    main = [
        state
        for state in states
        if (state.component_role or state.component).strip().lower() == "main"
    ]
    if main:
        return main[0] if len(main) == 1 else None
    return states[0] if len(states) == 1 else None


def _air_conditioner_command(
    device: BridgeDevice,
    state: BridgeState,
    command_name: str,
    argument_types: set[str],
) -> BridgeCommandDescriptor | None:
    matches = [
        command
        for command in device.commands
        if (command.component, command.capability, command.command)
        == (state.component, state.capability, command_name)
    ]
    if len(matches) != 1:
        return None
    command = matches[0]
    if (
        command.transport != "advanced"
        or command.confirmation != "state"
        or len(command.arguments) != 1
        or not command.arguments[0].required
        or command.arguments[0].sensitive
        or command.arguments[0].schema.get("type") not in argument_types
    ):
        return None
    if any(
        omission.component == state.component
        and omission.capability == state.capability
        and omission.command in (None, command_name)
        for omission in device.command_omissions
    ):
        return None
    safety_control = BridgeControl(
        "catalog_air_conditioner",
        "enumerated" if "string" in argument_types else "slider",
        command.label,
        component=command.component,
        capability=command.capability,
        attribute=state.attribute,
        commands=(command.command,),
    )
    return command if safe_observed_control(safety_control) else None


@dataclass(frozen=True)
class ThermostatBinding:
    """Exact state and Advanced command pairs of one SmartThings thermostat.

    Everything belongs to the component of the bound ``thermostatMode`` state,
    so a second zone of a multi-component thermostat is never mixed in. A
    command is None unless the catalog publishes exactly one usable descriptor
    beside its state; the observed web control stays the fallback then.
    """

    mode_state: BridgeState
    mode_command: BridgeCommandDescriptor | None = None
    supported_state: BridgeState | None = None
    heating_state: BridgeState | None = None
    heating_command: BridgeCommandDescriptor | None = None
    cooling_state: BridgeState | None = None
    cooling_command: BridgeCommandDescriptor | None = None


def thermostat_binding(device: BridgeDevice | None) -> ThermostatBinding | None:
    """Return the bindings of the main (or only) thermostat component."""
    if device is None:
        return None
    mode_state = _air_conditioner_state(device, "thermostatMode", None)
    if mode_state is None:
        return None
    heating_state = _air_conditioner_state(
        device, "heatingSetpoint", mode_state.component
    )
    cooling_state = _air_conditioner_state(
        device, "coolingSetpoint", mode_state.component
    )
    return ThermostatBinding(
        mode_state=mode_state,
        mode_command=_air_conditioner_command(
            device, mode_state, "setThermostatMode", {"string"}
        ),
        supported_state=air_conditioner_sibling(
            device, mode_state, "supportedThermostatModes"
        ),
        heating_state=heating_state,
        heating_command=(
            _air_conditioner_command(
                device, heating_state, "setHeatingSetpoint", {"integer", "number"}
            )
            if heating_state is not None
            else None
        ),
        cooling_state=cooling_state,
        cooling_command=(
            _air_conditioner_command(
                device, cooling_state, "setCoolingSetpoint", {"integer", "number"}
            )
            if cooling_state is not None
            else None
        ),
    )


DOOR_LOCK_CAPABILITY_ROLE = "lock"


def door_lock_command(
    device: BridgeDevice | None, state: BridgeState, command_name: str
) -> BridgeCommandDescriptor | None:
    """Return the one published lock/unlock command beside a ``lock`` state.

    The Bridge gives the ``lock`` role only to the standard SmartThings lock
    capability, so garage doors, valves and vendor capabilities never match.
    """
    if device is None or state.attribute != "lock":
        return None
    matches = [
        command
        for command in device.commands
        if (command.component, command.capability, command.command)
        == (state.component, state.capability, command_name)
        and command.capability_role == DOOR_LOCK_CAPABILITY_ROLE
    ]
    if len(matches) != 1:
        return None
    command = matches[0]
    if (
        command.transport != "advanced"
        or command.confirmation != "accepted_receipt"
        or command.arguments
    ):
        return None
    if any(
        omission.component == state.component
        and omission.capability == state.capability
        and omission.command in (None, command_name)
        for omission in device.command_omissions
    ):
        return None
    return command


def select_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return observed enumerated controls with explicit options."""
    return [
        control
        for control in device.controls.values()
        if control.kind == "enumerated"
        and bool(control.options)
        and control.attribute not in SELECT_PRIMARY_DOMAIN_ATTRIBUTES
        and safe_observed_control(control)
    ]


def select_control_for_state(
    device: BridgeDevice, state: BridgeState
) -> BridgeControl | None:
    """Return the unique observed select that mirrors one pushed state."""
    matches = [
        control
        for control in select_controls(device)
        if (control.component is None or control.component == state.component)
        and (control.capability is None or control.capability == state.capability)
        and control.attribute == state.attribute
    ]
    return matches[0] if len(matches) == 1 else None


def canonical_refresh_control(device: BridgeDevice) -> BridgeControl | None:
    """Return the one device-level Refresh control exposed to Home Assistant."""
    candidates = [
        control
        for control in device.controls.values()
        if _is_observed_refresh_control(control)
    ]
    if not candidates:
        return None
    main_components = {
        state.component
        for state in device.states.values()
        if (state.component_role or "").strip().lower() == "main"
    }
    return min(
        candidates,
        key=lambda control: (
            control.component not in main_components,
            control.component or "",
            control.control_id,
        ),
    )


def refresh_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return at most one canonical device-level Refresh control."""
    control = canonical_refresh_control(device)
    return [] if control is None else [control]


def noncanonical_refresh_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return observed component Refresh controls hidden behind the canonical one."""
    canonical = canonical_refresh_control(device)
    return [
        control
        for control in device.controls.values()
        if _is_observed_refresh_control(control) and control != canonical
    ]


def button_controls(device: BridgeDevice) -> list[BridgeControl]:
    """Return non-value button controls discovered from detail swatches."""
    canonical_refresh = canonical_refresh_control(device)
    return [
        control
        for control in device.controls.values()
        if control.kind == "button"
        and safe_observed_control(control)
        and (
            not _is_observed_refresh_control(control)
            or control == canonical_refresh
        )
    ]


def control_label(control: BridgeControl, fallback: str) -> str:
    """Return a readable control label."""
    return control.label or fallback


def control_supports_command(control: BridgeControl, command: str) -> bool:
    """Match a web control command without confusing Play with Play Track."""
    command_lower = command.lower()
    aliases = {
        "on": {"on", "switchon", "enable", "enabled"},
        "off": {"off", "switchoff", "disable", "disabled"},
        "setvolume": {"setvolume", "volume"},
        "unmute": {"unmute", "mute"},
        "playtrackandresume": {"playtrackandresume", "play track and resume"},
    }.get(command_lower, {command_lower})
    values = [
        control.control_id,
        control.label or "",
        control.attribute or "",
        *control.commands,
        *control.option_commands.values(),
    ]
    normalized = {
        " ".join(value.lower().replace("_", " ").replace("-", " ").split())
        for value in values
    }
    compact = {value.replace(" ", "") for value in normalized}
    return any(alias in normalized or alias.replace(" ", "") in compact for alias in aliases)


def numeric_range_for(device: BridgeDevice, state: BridgeState) -> tuple[float, float, float]:
    """Infer a HA number range from sibling range metadata or conservative defaults."""
    for sibling in device.states.values():
        if sibling.component != state.component:
            continue
        if sibling.attribute not in {
            f"{state.attribute}Range",
            f"{state.attribute}Ranges",
            "range",
            "ranges",
        }:
            continue
        parsed = _parse_numeric_range(sibling.value)
        if parsed is not None:
            return parsed
    if state.attribute in {"level", "fanSpeed", "percent"}:
        return (0.0, 100.0, 1.0)
    if state.attribute == "detectionFrequency":
        return (0.0, 3600.0, 1.0)
    if state.attribute == "colorTemperature":
        return (1500.0, 9000.0, 1.0)
    return (0.0, 100.0, 1.0)


def option_values(value: Any) -> list[str]:
    """Extract option strings from normalized SmartThings option payloads."""
    if isinstance(value, str):
        return [value] if value else []
    if isinstance(value, list):
        result = []
        for item in value:
            if isinstance(item, str):
                result.append(item)
            elif isinstance(item, dict):
                for key in ("value", "id", "name"):
                    candidate = item.get(key)
                    if isinstance(candidate, str):
                        result.append(candidate)
                        break
        return result
    if isinstance(value, dict):
        for key in ("values", "options", "supportedValues", "supportedModes"):
            nested = value.get(key)
            if nested is not None:
                return option_values(nested)
    return []


def token_values(value: Any) -> list[str]:
    """Extract whitespace/comma-delimited capability tokens or structured options."""
    if isinstance(value, str):
        return [item for item in re.split(r"[\s,]+", value.strip()) if item]
    return option_values(value)


def primary_state_attributes(
    device: BridgeDevice,
    attributes: Iterable[str],
    *,
    component: str | None = None,
) -> dict[str, Any]:
    """Preserve primary-domain raw values without losing duplicate component keys."""
    allowed = set(attributes)
    selected = [
        state
        for state in device.states.values()
        if state.attribute in allowed
        and (component is None or state.component == component)
    ]
    counts: dict[str, int] = {}
    for state in selected:
        counts[state.attribute] = counts.get(state.attribute, 0) + 1
    return {
        (
            state.attribute
            if counts[state.attribute] == 1
            else _state_attribute_key(state)
        ): state.value
        for state in selected
    }


def _state_attribute_key(state: BridgeState) -> str:
    qualifier = _readable_state_role(state, "component") or _readable_state_role(
        state, "capability"
    )
    if qualifier is not None:
        slug = re.sub(r"[^0-9a-zA-Z가-힣]+", "_", qualifier).strip("_").lower()
        if slug:
            return f"smartthings_{slug}_{state.attribute}"
    return f"smartthings_{state.component}_{state.capability}_{state.attribute}"


def sensor_state_allowed(
    attribute: str,
    *,
    firmware: bool = False,
    primary_domain: bool = False,
    image_device: bool = True,
) -> bool:
    """Return whether a normalized state needs a sensor representation."""
    return (
        attribute != "switch"
        and attribute not in BINARY_ATTRIBUTES
        and attribute not in EVENT_ATTRIBUTES
        and attribute not in SENSITIVE_IMAGE_ATTRIBUTES
        and (image_device or attribute not in IMAGE_ATTRIBUTES)
        and not firmware
        and not primary_domain
    )


def state_has_entity_value(state: BridgeState) -> bool:
    """Return whether a normalized state contains content worth exposing."""
    return state.value is not None


GEOLOCATION_TRACKER_ATTRIBUTES = frozenset({
    "accuracy",
    "altitudeAccuracy",
    "heading",
    "lastUpdateTime",
    "latitude",
    "longitude",
    "method",
    "speed",
    "valid",
})


@dataclass(frozen=True)
class PrimaryDomainOwnership:
    """Which rich domains a device has; the same answer for each of its states."""

    media: bool
    fan: bool
    cover: bool
    climate: bool


def primary_domain_ownership(device: BridgeDevice) -> PrimaryDomainOwnership:
    """Classify one device once before looking at all of its states."""
    return PrimaryDomainOwnership(
        media=is_media_device(device),
        fan=is_fan_device(device),
        cover=is_cover_device(device),
        climate=is_climate_device(device),
    )


def sensor_state_owned_by_primary_domain(
    device: BridgeDevice,
    state: BridgeState,
    ownership: PrimaryDomainOwnership | None = None,
) -> bool:
    """Avoid raw sensor duplicates when an official-style rich domain owns a state."""
    owner = ownership if ownership is not None else primary_domain_ownership(device)
    attribute = state.attribute
    if state.capability_role == "geolocation" and attribute in GEOLOCATION_TRACKER_ATTRIBUTES:
        # Coordinates belong to the device_tracker, never to raw sensors.
        return True
    if owner.media and attribute in MEDIA_ATTRIBUTES:
        return True
    if owner.fan and (attribute in FAN_ATTRIBUTES or attribute in {"level", "percent"}):
        return True
    if owner.cover and attribute in COVER_ATTRIBUTES:
        return True
    if owner.climate and attribute in {
        "coolingSetpoint",
        "heatingSetpoint",
        "supportedThermostatModes",
        "targetTemperature",
        "thermostatMode",
    }:
        return True
    if attribute in {"mute", "volume"} and not owner.media:
        return False
    if number_control_for_state(device, state) is not None:
        return True
    if select_control_for_state(device, state) is not None:
        return True
    if attribute in {
        "colorTemperature",
        "colorTemperatureRange",
        "hue",
        "level",
        "levelRange",
        "saturation",
        "supportedColorModes",
    } and any(
        candidate.attribute == "switch"
        and candidate.component == state.component
        and control_kind(device, candidate) == "light"
        and toggle_control_for_state(device, candidate) is not None
        for candidate in device.states.values()
    ):
        return True
    toggle = toggle_control_for_state(device, state)
    if (
        toggle is not None
        and attribute not in {"switch", "mute", "windowShade"}
        and safe_generic_toggle_control(toggle)
    ):
        return True
    return False


def firmware_states(device: BridgeDevice) -> dict[str, BridgeState]:
    """Return one coherent firmware capability instead of raw duplicate sensors."""
    by_capability: dict[tuple[str, str], dict[str, BridgeState]] = {}
    for state in device.states.values():
        if state.attribute in FIRMWARE_ATTRIBUTES and state_has_entity_value(state):
            by_capability.setdefault((state.component, state.capability), {})[
                state.attribute
            ] = state
    candidates = [
        states
        for states in by_capability.values()
        if "currentVersion" in states and "availableVersion" in states
    ]
    if not candidates:
        return {}
    return max(candidates, key=lambda states: len(states))


def device_software_version(device: BridgeDevice) -> str | None:
    """Return a compact device-registry software version when firmware reports one."""
    state = firmware_states(device).get("currentVersion")
    value = _device_metadata_value(state)
    if value is None:
        value = _first_device_metadata_value(device, "mnfv", "txicDeviceFwVer")
    if value is None:
        return None
    return re.sub(r"\s+\(\d+\)$", "", value) or value


def device_manufacturer(device: BridgeDevice) -> str | None:
    """Return the pushed manufacturer name when SmartThings supplies it."""
    return _first_device_metadata_value(device, "mnmn")


_DEVICE_TYPE_MODELS_KO = {
    "accessory": "액세서리",
    "ai_speaker_lux_one": "AI 스피커",
    "air_purifier": "공기청정기",
    "air_quality_sensor": "공기질 센서",
    "bleD2D": "블루투스 기기",
    "button_1": "버튼",
    "camera_security": "보안 카메라",
    "charger_hub": "충전 허브",
    "coffee_machine": "커피 머신",
    "contact_sensor": "문열림 센서",
    "custom_door": "도어",
    "custom_floor_ac_rac": "에어컨",
    "custom_light_mood": "무드등",
    "custom_light_pendant": "펜던트 조명",
    "custom_light_strip": "스트립 조명",
    "custom_light_tube": "튜브 조명",
    "custom_window_h": "창문",
    "dishwasher": "식기세척기",
    "dryer": "건조기",
    "elevator": "엘리베이터",
    "energy_monitoring": "에너지 모니터",
    "fan": "선풍기",
    "floor_ac": "에어컨",
    "garage_door": "차고문",
    "general_display": "디스플레이",
    "home_theater": "홈시어터",
    "hub": "허브",
    "humidifier": "가습기",
    "illuminance_sensor": "조도 센서",
    "light_bulb": "전구",
    "light_ceiling": "천장등",
    "moisture_sensor_1": "누수 센서",
    "motion_sensor_1": "모션 센서",
    "multipurpose_sensor_1": "다목적 센서",
    "outlet_1": "콘센트",
    "presence_sensor": "재실 센서",
    "qooker": "쿠커",
    "range_extender": "신호 확장기",
    "refrigerator": "냉장고",
    "remote": "리모컨",
    "shade": "블라인드",
    "smoke_sensor": "연기 감지기",
    "soundbar": "사운드바",
    "speaker": "스피커",
    "smart_tag": "스마트태그",
    "smart_tag_2": "스마트태그",
    "switch": "스위치",
    "temp_humidity_sensor": "온습도 센서",
    "thermostat": "온도조절기",
    "unknown": "스마트 기기",
    "washer": "세탁기",
    "wifi_hub_1": "Wi-Fi 허브",
}


def is_people_counter(device: BridgeDevice) -> bool:
    """Recognize a counter from observed data, never from its label or icon."""
    if any(state.attribute == "peopleCounter" and type(state.value) is int
           and state.value >= 0 for state in device.states.values()):
        return True
    for command in device.commands:
        if command.command != "setPeopleCounter" or command.transport != "advanced":
            continue
        if len(command.arguments) != 1:
            continue
        argument = command.arguments[0]
        schema = argument.schema
        minimum, maximum = schema.get("minimum"), schema.get("maximum")
        if (argument.required and not argument.sensitive and schema.get("type") == "integer"
            and type(minimum) in (int, float) and type(maximum) in (int, float)
            and 0 <= minimum <= maximum <= 2**53 - 1
            and not any(omission.component == command.component
                        and omission.capability == command.capability
                        and omission.command in (None, command.command)
                        for omission in device.command_omissions)):
            return True
    return False


def people_count_value(state: BridgeState | None) -> int | None:
    """Read a real non-negative integral count; never treat input/invalid data as zero."""
    if state is None or state.attribute != "peopleCounter":
        return None
    value = state.value
    if type(value) not in (int, float) or not 0 <= value <= 2**53 - 1:
        return None
    return int(value) if int(value) == value else None


def occupancy_value(value: Any) -> bool | None:
    """Decode explicit occupancy states only; null/unknown are not absence."""
    if isinstance(value, bool):
        return value
    if type(value) in (int, float) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"occupied", "present", "detected", "on"}:
            return True
        if normalized in {"unoccupied", "not present", "clear", "off"}:
            return False
    return None


def occupancy_source_states(device: BridgeDevice) -> list[BridgeState]:
    """Select one real occupancy/count attribute per component, not command input.

    Explicit occupancy takes precedence over count. Multiple explicit sources
    are ambiguous: never pick the first, combine counts, or substitute motion.
    """
    components: dict[str, dict[str, list[BridgeState]]] = {}
    for state in device.states.values():
        if state.attribute in {"peopleCounter", "occupancy"}:
            sources = components.setdefault(state.component, {"peopleCounter": [], "occupancy": []})
            sources[state.attribute].append(state)
    result = []
    for component in sorted(components):
        sources = components[component]
        preferred = sources["occupancy"] or sources["peopleCounter"]
        if len(preferred) == 1:
            result.append(preferred[0])
    return result


def device_model(device: BridgeDevice) -> str | None:
    """Prefer a reported model, then observed function, before icon/type labels."""
    reported = _first_device_metadata_value(device, "mnmo", "model", "modelCode")
    if reported is not None:
        return reported
    if is_people_counter(device):
        return "재실 센서 (인원 카운터)"
    if any(state.attribute == "occupancy" for state in device.states.values()):
        return "재실 센서"
    category_rows = getattr(device.advanced, "sensor_categories", ())
    main_components = {state.component for state in device.states.values()
                       if state.component == "main" or state.component_role == "main"}
    main_components.update(command.component for command in device.commands
                           if command.component == "main" or command.component_role == "main")
    categories = {category for component, values in category_rows
                  if component in main_components or (len(category_rows) == 1 and not main_components)
                  for category in values}
    if "PresenceSensor" in categories and "MobilePresence" not in categories:
        return "재실 센서"
    asset_type = device.presentation.asset_type if device.presentation else None
    if asset_type and _normalized_device_type(device.device_type) in {
        "",
        "accessory",
        "bled2d",
        "none",
        "unknown",
    }:
        mapped_asset = _DEVICE_TYPE_MODELS_KO.get(asset_type)
        if mapped_asset is not None:
            return mapped_asset
    if device.device_type:
        mapped = _DEVICE_TYPE_MODELS_KO.get(device.device_type)
        if mapped is not None:
            return mapped
        normalized = re.sub(r"_\d+$", "", device.device_type.strip())
        normalized = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", normalized)
        return normalized.replace("_", " ").strip().title() or None
    return _first_device_metadata_value(device, "mnmo", "model", "modelCode")


def device_hardware_version(device: BridgeDevice) -> str | None:
    """Return the pushed hardware revision when available."""
    return _first_device_metadata_value(device, "mnhw")


def _first_device_metadata_value(
    device: BridgeDevice, *attributes: str
) -> str | None:
    for attribute in attributes:
        for state in device.states.values():
            if state.attribute != attribute:
                continue
            value = _device_metadata_value(state)
            if value is not None:
                return value
    return None


def _device_metadata_value(state: BridgeState | None) -> str | None:
    if state is None or not isinstance(state.value, str):
        return None
    value = state.value.strip()
    return value if 0 < len(value) <= 255 else None


def signal_metrics_native_value(value: Any, updated_at: str | None = None) -> Any:
    """Return the SmartThings Web display string for received signal metrics."""
    if isinstance(value, str):
        return value if len(value) <= 255 else "data"
    if not isinstance(value, dict):
        return sensor_native_value(value)
    lqi = _number_from_keys(value, "lqi", "LQI")
    rssi = _number_from_keys(value, "rssi", "RSSI")
    if lqi is None and rssi is None:
        return "data"
    parts: list[str] = []
    timestamp = _signal_metrics_timestamp(value, updated_at)
    if timestamp:
        parts.append(f"KST-9: {timestamp}")
    if lqi is not None:
        parts.append(f"LQI: {_compact_number(lqi)}")
    if rssi is not None:
        parts.append(f"RSSI: {_compact_number(rssi)}dbm")
    result = " ".join(parts)
    return result if len(result) <= 255 else "data"


def sensor_native_value(value: Any) -> Any:
    """Return a HA-safe primary sensor value without dropping structured content."""
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (int, float)):
        return value if finite_number(value) else None
    if isinstance(value, str):
        return value if len(value) <= 255 else "data"
    if isinstance(value, list):
        return f"{len(value)} items"
    if isinstance(value, dict):
        return "data"
    return None


def _signal_metrics_timestamp(value: dict[str, Any], fallback: str | None) -> str | None:
    for key in ("timestamp", "updatedAt", "time"):
        candidate = value.get(key)
        if isinstance(candidate, str):
            parsed = _timestamp(candidate)
            if parsed is not None:
                return parsed.strftime("%Y/%m/%d %H:%M")
    parsed = _timestamp(fallback)
    return parsed.strftime("%Y/%m/%d %H:%M") if parsed is not None else None


def _compact_number(value: float) -> str:
    return str(int(value)) if value.is_integer() else f"{value:g}"


def sensor_extra_attributes(value: Any) -> dict[str, Any]:
    """Retain normalized structured or long values as entity attributes."""
    if isinstance(value, (dict, list)) or (isinstance(value, str) and len(value) > 255):
        return {"value": deepcopy(value)}
    return {}


def parse_command_result(
    raw: dict[str, Any], client_request_id: str, target_type: str | None = None
) -> BridgeCommandResult | None:
    """Accept only a result bound to this request and an authoritative state source."""
    status = raw.get("status")
    confirmation = raw.get("confirmation")
    transport = raw.get("transport")
    lifecycle = raw.get("lifecycle")
    sequence = raw.get("sequence")
    if (
        raw.get("schemaVersion") != 1
        or raw.get("clientRequestId") != client_request_id
        or transport
        not in {"smartthings_web_ui", "advanced", "location_native", "internal", "dom"}
        or status not in {"confirmed", "already_confirmed", "accepted_unconfirmed"}
        or confirmation
        not in {
            "device_event",
            "inventory_snapshot",
            "current_state",
            "security_arm_state_event",
            "advanced_read",
            "accepted_receipt",
        }
        or not isinstance(sequence, int)
        or isinstance(sequence, bool)
        or sequence < 0
    ):
        return None
    if confirmation == "security_arm_state_event" and target_type != "location":
        return None
    if confirmation == "inventory_snapshot" and target_type != "device":
        return None
    # Location modes and rules are confirmed by reading them back through Advanced.
    if confirmation == "advanced_read" and target_type not in {"location", "rule", "hub", "preference"}:
        return None
    if status == "confirmed" and confirmation != "device_event":
        if confirmation not in {"inventory_snapshot", "security_arm_state_event", "advanced_read"}:
            return None
    if status == "already_confirmed" and confirmation not in {"current_state", "advanced_read"}:
        return None
    if status == "accepted_unconfirmed":
        if confirmation != "accepted_receipt" or target_type not in {None, "device", "rule", "hub"}:
            return None
        expected_lifecycle = "ACCEPTED_UNCONFIRMED"
    else:
        if confirmation == "accepted_receipt":
            return None
        expected_lifecycle = (
            "CONFIRMED_BY_EVENT"
            if confirmation in {"device_event", "security_arm_state_event"}
            else "CONFIRMED_BY_STATUS"
        )
    if lifecycle is not None and lifecycle != expected_lifecycle:
        return None
    return BridgeCommandResult(
        status=status,
        sequence=sequence,
        confirmation=confirmation,
        transport=transport,
        lifecycle=expected_lifecycle,
    )


def parse_location(raw: Any) -> BridgeLocation | None:
    """Parse old/new Bridge location shapes."""
    if isinstance(raw, dict):
        location_id = raw.get("id")
        name = raw.get("name")
        updated_at = raw.get("updatedAt")
        if not isinstance(location_id, str) or not isinstance(name, str):
            return None
        if updated_at is not None and (
            not isinstance(updated_at, str) or _timestamp(updated_at) is None
        ):
            return None
        arm_state = raw.get("armState")
        return BridgeLocation(
            location_id=location_id,
            name=name,
            arm_state=arm_state if isinstance(arm_state, str) else None,
            updated_at=updated_at,
        )
    return None


def parse_scene(raw: Any) -> BridgeScene | None:
    """Parse one normalized scene entry."""
    if not isinstance(raw, dict):
        return None
    scene_id = raw.get("id")
    location_id = raw.get("locationId")
    name = raw.get("name")
    updated_at = raw.get("updatedAt")
    if not all(isinstance(value, str) and value for value in (scene_id, location_id, name)):
        return None
    if updated_at is not None and (
        not isinstance(updated_at, str) or _timestamp(updated_at) is None
    ):
        return None
    return BridgeScene(
        scene_id=scene_id,
        location_id=location_id,
        name=name,
        updated_at=updated_at,
    )


def parse_image_update(raw: Any) -> BridgeImageUpdate | None:
    """Parse a sanitized Bridge camera cache SSE event."""
    if not isinstance(raw, dict) or raw.get("schemaVersion") != 1 or raw.get("type") != "image":
        return None
    sequence = raw.get("sequence")
    image = raw.get("image")
    if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 0:
        return None
    if not isinstance(image, dict):
        return None
    captured_at = image.get("capturedAt")
    content_type = image.get("contentType")
    if (
        not isinstance(captured_at, str)
        or _timestamp(captured_at) is None
        or content_type not in {"image/jpeg", "image/png", "image/webp"}
    ):
        return None
    return BridgeImageUpdate(sequence, captured_at, content_type)


def parse_device_presentation(raw: Any) -> BridgeDevicePresentation | None:
    """Parse only public SmartThings icon and animation asset metadata."""
    if not isinstance(raw, dict):
        return None
    asset_type_raw = raw.get("assetType")
    asset_type = (
        asset_type_raw
        if isinstance(asset_type_raw, str)
        and re.fullmatch(r"[a-z0-9_-]{1,80}", asset_type_raw)
        else None
    )
    icon_url = _safe_device_asset_url(raw.get("iconUrl"), animation=False)
    inactive_icon_url = _safe_device_asset_url(
        raw.get("inactiveIconUrl"), animation=False
    )
    animation_url = _safe_device_asset_url(raw.get("animationUrl"), animation=True)
    if not any((asset_type, icon_url, inactive_icon_url, animation_url)):
        return None
    return BridgeDevicePresentation(
        asset_type=asset_type,
        icon_url=icon_url,
        inactive_icon_url=inactive_icon_url,
        animation_url=animation_url,
    )


def _safe_device_asset_url(value: Any, *, animation: bool) -> str | None:
    if not isinstance(value, str) or len(value) > 512:
        return None
    try:
        parsed = urlparse(value)
        if (
            parsed.scheme != "https"
            or parsed.username
            or parsed.password
            or parsed.port
            or parsed.query
            or parsed.fragment
        ):
            return None
    except ValueError:
        return None
    if animation:
        if parsed.hostname != "app-asset.samsungiotcloud.com" or not re.fullmatch(
            r"/assets/icons/published/[a-z0-9_-]{1,80}/[a-z0-9_-]{1,80}\.json",
            parsed.path,
        ):
            return None
    elif parsed.hostname != "client.smartthings.com" or not parsed.path.startswith(
        "/icons/"
    ):
        return None
    return value


def parse_control(raw: Any) -> BridgeControl | None:
    """Parse one normalized control from a detail swatch."""
    if not isinstance(raw, dict):
        return None
    control_id = raw.get("id")
    kind = raw.get("kind")
    if (
        not isinstance(control_id, str)
        or kind not in {"button", "color", "enumerated", "slider", "toggle", "value"}
    ):
        return None
    label = raw.get("label")
    component = raw.get("component")
    capability = raw.get("capability")
    attribute = raw.get("attribute")
    transport = raw.get("transport")
    if transport is not None and (
        not isinstance(transport, str)
        or transport not in {"advanced", "location_native"}
    ):
        return None
    minimum = raw.get("min")
    maximum = raw.get("max")
    step = raw.get("step")
    return BridgeControl(
        control_id=control_id,
        kind=kind,
        label=label if isinstance(label, str) else None,
        component=component if isinstance(component, str) else None,
        capability=capability if isinstance(capability, str) else None,
        attribute=attribute if isinstance(attribute, str) else None,
        commands=tuple(
            dict.fromkeys(
                ([raw["command"]] if isinstance(raw.get("command"), str) else [])
                + option_values(raw.get("commands"))
            )
        ),
        options=tuple(option_values(raw.get("options"))),
        option_labels=_safe_string_map(raw.get("optionLabels")),
        option_commands=_safe_string_map(raw.get("optionCommands")),
        minimum=float(minimum)
        if isinstance(minimum, (int, float)) and not isinstance(minimum, bool)
        else None,
        maximum=float(maximum)
        if isinstance(maximum, (int, float)) and not isinstance(maximum, bool)
        else None,
        step=float(step)
        if isinstance(step, (int, float)) and not isinstance(step, bool)
        else None,
        transport=transport if isinstance(transport, str) else None,
    )


def _safe_string_map(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    return {
        key: item
        for key, item in value.items()
        if isinstance(key, str)
        and isinstance(item, str)
        and key not in {"__proto__", "prototype", "constructor"}
        and 0 < len(key) <= 255
        and 0 < len(item) <= 255
    }


def parse_state(raw: dict[str, Any]) -> BridgeState | None:
    """Parse one Bridge state."""
    component = raw.get("component")
    capability = raw.get("capability")
    attribute = raw.get("attribute")
    if not all(isinstance(value, str) and value for value in (component, capability, attribute)):
        return None
    unit = raw.get("unit")
    updated_at = raw.get("updatedAt")
    if updated_at is not None and (
        not isinstance(updated_at, str) or _timestamp(updated_at) is None
    ):
        return None
    return BridgeState(
        component=component,
        capability=capability,
        attribute=attribute,
        value=raw.get("value"),
        unit=unit if isinstance(unit, str) else None,
        updated_at=updated_at,
        component_role=_safe_role(raw.get("componentRole")),
        capability_role=_safe_role(raw.get("capabilityRole")),
        command_read_verified=(raw.get("commandReadVerified") is True
                               and raw.get("source") == "COMMAND_STATUS_RECHECK"),
    )


def _event_sequence(event: dict[str, Any]) -> int | None:
    sequence = event.get("sequence")
    return sequence if isinstance(sequence, int) and not isinstance(sequence, bool) and sequence >= 0 else None


def _state_event_device(
    inventory: BridgeInventory,
    event: dict[str, Any],
) -> tuple[bool, BridgeDevice | None]:
    """Return whether this is a device state event, and its known device."""
    device_id = event.get("deviceId")
    if not isinstance(device_id, str) or not isinstance(event.get("state"), dict):
        return False, None
    return True, inventory.devices.get(device_id)


def _state_event_for_other_location(
    inventory: BridgeInventory,
    location_id: str,
    event: dict[str, Any],
) -> bool:
    is_state, device = _state_event_device(inventory, event)
    return is_state and device is not None and device.location_id != location_id


def _state_event_needs_inventory(
    inventory: BridgeInventory,
    event: dict[str, Any],
) -> bool:
    is_state, device = _state_event_device(inventory, event)
    return is_state and device is None


def _carry_over_device(device: BridgeDevice) -> BridgeDevice:
    """Copy one kept device; its state and control objects are never edited in place."""
    return replace(device, states=dict(device.states), controls=dict(device.controls))


def _copy_state(state: BridgeState) -> BridgeState:
    """Copy one state; only a list or object value needs a deep copy."""
    value = state.value
    if value is None or isinstance(value, (str, int, float)):
        return replace(state)
    return replace(state, value=deepcopy(value))


def _keep_equal(present: Any, candidate: Any) -> Any:
    """Keep the stored object when nothing changed, else copy the new one."""
    return present if candidate == present else deepcopy(candidate)


def _state_is_newer(candidate: BridgeState, current: BridgeState) -> bool:
    if candidate.updated_at is not None and candidate.updated_at == current.updated_at:
        # Same text: newer only when the stored time was never a valid one.
        return _timestamp(current.updated_at) is None
    candidate_time = _timestamp(candidate.updated_at)
    current_time = _timestamp(current.updated_at)
    if current_time is None:
        return True
    if candidate_time is None:
        return False
    return candidate_time > current_time


def _inventory_visible_changes(
    current: BridgeInventory,
    merged: BridgeInventory,
) -> tuple[
    set[str],
    set[tuple[str, tuple[str, str, str]]],
]:
    """Return exact device/state listeners affected by a full snapshot."""
    changed_device_ids: set[str] = set()
    changed_state_keys: set[tuple[str, tuple[str, str, str]]] = set()
    for device_id in current.devices.keys() | merged.devices.keys():
        before = current.devices.get(device_id)
        after = merged.devices.get(device_id)
        if before is None or after is None:
            changed_device_ids.add(device_id)
            states = before.states if before is not None else after.states
            changed_state_keys.update((device_id, key) for key in states)
            continue
        all_state_keys = before.states.keys() | after.states.keys()
        for state_key in all_state_keys:
            left = before.states.get(state_key)
            right = after.states.get(state_key)
            if left is right:
                continue
            if left is None or right is None or not _inventory_state_equal(left, right):
                changed_device_ids.add(device_id)
                changed_state_keys.add((device_id, state_key))
        if before.online != after.online:
            changed_device_ids.add(device_id)
            changed_state_keys.update((device_id, key) for key in all_state_keys)
        if _device_visible_payload(before) != _device_visible_payload(after):
            changed_device_ids.add(device_id)
    return changed_device_ids, changed_state_keys


def _inventory_state_equal(left: BridgeState, right: BridgeState) -> bool:
    """Ignore timestamp churn except where time is part of entity semantics."""
    if not _state_payload_equal(left, right):
        return False
    if left.attribute == "signalMetrics" or left.attribute in EVENT_ATTRIBUTES:
        return _timestamp(left.updated_at) == _timestamp(right.updated_at)
    return True


def _device_visible_payload(device: BridgeDevice) -> tuple[Any, ...]:
    """Return device data that changes HA state outside individual states."""
    return (
        device.location_id,
        device.room_id,
        device.room_source,
        device.name,
        device.device_type,
        device.online,
        device.presentation,
        device.controls,
        device.commands,
        device.command_omissions,
        device.advanced,
    )


def _inventory_discovery_payload_equal(
    left: BridgeInventory,
    right: BridgeInventory,
) -> bool:
    """Compare only structure and metadata consumed by global discovery."""
    return (
        left.devices.keys() == right.devices.keys()
        and _inventory_discovery_payload(left) == _inventory_discovery_payload(right)
        and all(
            _device_discovery_equal(left.devices[device_id], device)
            for device_id, device in right.devices.items()
        )
    )


def _inventory_discovery_payload(inventory: BridgeInventory) -> tuple[Any, ...]:
    locations = tuple(
        (location_id, *_location_discovery_payload(location))
        for location_id, location in sorted(inventory.locations.items())
    )
    rooms = tuple(sorted(inventory.rooms.items()))
    scenes = tuple(
        (
            scene_id,
            scene.location_id,
            scene.name,
        )
        for scene_id, scene in sorted(inventory.scenes.items())
    )
    return (
        inventory.ready,
        inventory.bridge_version,
        inventory.protocol_version,
        locations,
        rooms,
        scenes,
        tuple(sorted(inventory.device_aliases.items())),
        tuple(
            _location_automation_discovery_payload(item)
            for _location_id, item in sorted(inventory.location_automations.items())
        ),
    )


def _location_automation_discovery_payload(
    automation: BridgeLocationAutomation,
) -> tuple[Any, ...]:
    """Return which mode and rule entities exist, not their current values."""
    return (
        automation.location_id,
        None
        if automation.modes is None
        else tuple((mode.mode_id, mode.name, mode.label) for mode in automation.modes),
        automation.can_set_mode,
        None
        if automation.rules is None
        else tuple((rule.rule_id, rule.name) for rule in automation.rules),
    )


def _location_discovery_payload(
    location: BridgeLocation | str,
) -> tuple[str, str | None]:
    if isinstance(location, BridgeLocation):
        return location.name, location.arm_state
    return location, None


def _device_discovery_equal(before: BridgeDevice, after: BridgeDevice) -> bool:
    if _device_discovery_metadata(before) != _device_discovery_metadata(after):
        return False
    if before.states.keys() == after.states.keys() and all(
        after.states[key] is state for key, state in before.states.items()
    ):
        return True
    return _device_discovery_states(before) == _device_discovery_states(after)


def _device_discovery_states(device: BridgeDevice) -> tuple[Any, ...]:
    return tuple(
        sorted(
            (
                state.component,
                state.capability,
                state.attribute,
                state.unit,
                state.component_role,
                state.capability_role,
                state_has_entity_value(state),
            )
            for state in device.states.values()
        )
    )


def _device_discovery_metadata(device: BridgeDevice) -> tuple[Any, ...]:
    return (
        device.location_id,
        device.room_id,
        device.room_source,
        device.name,
        device.device_type,
        device.presentation,
        device.controls,
        device.commands,
        device.command_omissions,
        device.advanced,
    )


def _state_payload_equal(left: BridgeState, right: BridgeState) -> bool:
    """Return whether an update changes anything visible in Home Assistant."""
    return (
        left.value == right.value
        and left.unit == right.unit
        and left.component_role == right.component_role
        and left.capability_role == right.capability_role
    )


def _merge_device_aliases(
    current: dict[str, str],
    latest: dict[str, str],
    devices: dict[str, BridgeDevice],
    *,
    authoritative: bool,
) -> dict[str, str]:
    """Retain only aliases whose source is hidden and canonical target exists."""
    merged = latest if authoritative else {**current, **latest}
    return {
        alias: canonical
        for alias, canonical in merged.items()
        if alias not in devices and canonical in devices and alias != canonical
    }


def _merge_locations(
    current: dict[str, BridgeLocation | str],
    latest: dict[str, BridgeLocation | str],
) -> dict[str, BridgeLocation | str]:
    merged = dict(current)
    for location_id, candidate in latest.items():
        present = merged.get(location_id)
        if (
            isinstance(candidate, BridgeLocation)
            and isinstance(present, BridgeLocation)
            and not _metadata_is_newer(candidate.updated_at, present.updated_at)
        ):
            continue
        merged[location_id] = candidate
    return merged


def _merge_location_automations(
    current: dict[str, BridgeLocationAutomation],
    latest: dict[str, BridgeLocationAutomation],
    latest_locations: set[str],
    *,
    authoritative: bool,
) -> dict[str, BridgeLocationAutomation]:
    """Merge per part: a part the Bridge has not read yet keeps the last value."""
    merged = (
        {
            location_id: item
            for location_id, item in current.items()
            if location_id in latest_locations
        }
        if authoritative
        else dict(current)
    )
    for location_id, item in latest.items():
        previous = merged.get(location_id)
        if previous is not None:
            modes_read = item.modes is not None
            item = BridgeLocationAutomation(
                location_id=location_id,
                modes=item.modes if modes_read else previous.modes,
                current_mode_id=(
                    item.current_mode_id
                    if modes_read or item.current_mode_id is not None
                    else previous.current_mode_id
                ),
                can_set_mode=item.can_set_mode if modes_read else previous.can_set_mode,
                rules=item.rules if item.rules is not None else previous.rules,
            )
        merged[location_id] = item
    return merged


def location_automation(
    inventory: BridgeInventory, location_id: str
) -> BridgeLocationAutomation | None:
    """Return modes and rules of one location, if the Bridge read them."""
    return getattr(inventory, "location_automations", {}).get(location_id)


def _merge_scenes(
    current: dict[str, BridgeScene], latest: dict[str, BridgeScene]
) -> dict[str, BridgeScene]:
    merged = dict(current)
    for scene_id, candidate in latest.items():
        present = merged.get(scene_id)
        if present is None or _metadata_is_newer(candidate.updated_at, present.updated_at):
            merged[scene_id] = candidate
    return merged


def _metadata_is_newer(candidate: str | None, current: str | None) -> bool:
    current_time = _timestamp(current)
    candidate_time = _timestamp(candidate)
    if current_time is None:
        return True
    if candidate_time is None:
        return False
    return candidate_time >= current_time


def _image_update_is_newer(candidate: BridgeImageUpdate, current: BridgeImageUpdate) -> bool:
    if candidate.sequence > current.sequence:
        return True
    candidate_time = _timestamp(candidate.captured_at)
    current_time = _timestamp(current.captured_at)
    if current_time is None:
        return True
    if candidate_time is None:
        return False
    if candidate.sequence < current.sequence:
        return candidate_time > current_time
    return candidate_time > current_time


def _parse_numeric_range(value: Any) -> tuple[float, float, float] | None:
    if isinstance(value, dict):
        minimum = _number_from_keys(value, "minimum", "min", "minValue")
        maximum = _number_from_keys(value, "maximum", "max", "maxValue")
        step = _number_from_keys(value, "step", "interval", "increment") or 1.0
        if minimum is not None and maximum is not None and minimum < maximum:
            return (minimum, maximum, step)
    if isinstance(value, list) and value:
        numbers = [
            float(item)
            for item in value
            if isinstance(item, (int, float)) and not isinstance(item, bool)
        ]
        if len(numbers) >= 2:
            return (min(numbers), max(numbers), 1.0)
        for item in value:
            parsed = _parse_numeric_range(item)
            if parsed is not None:
                return parsed
    return None


def _number_from_keys(value: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        candidate = value.get(key)
        if finite_number(candidate):
            return float(candidate)
    return None


def _control_mentions(control: BridgeControl, *needles: str) -> bool:
    haystack = " ".join(
        item.lower()
        for item in (
            control.control_id,
            control.kind,
            control.label or "",
            control.attribute or "",
            *control.commands,
        )
    )
    return any(needle.lower() in haystack for needle in needles)


def _device_has_audio_volume_evidence(device: BridgeDevice) -> bool:
    if device_has_any_state(device, {"volume"}):
        return True
    return any(
        safe_observed_control(control)
        and (control.attribute == "volume" or control.capability == "audioVolume")
        for control in device.controls.values()
    )


def _device_has_audio_mute_evidence(device: BridgeDevice) -> bool:
    if device_has_any_state(device, {"mute"}):
        return True
    return any(
        safe_observed_control(control)
        and (control.attribute == "mute" or control.capability == "audioMute")
        for control in device.controls.values()
    )


def _device_has_explicit_non_media_accessory_identity(device: BridgeDevice) -> bool:
    device_type = _normalized_device_type(device.device_type)
    asset_type = (
        _normalized_device_type(device.presentation.asset_type)
        if device.presentation
        else ""
    )
    if device_type in NON_MEDIA_ACCESSORY_ASSET_TYPES:
        return True
    if asset_type in NON_MEDIA_ACCESSORY_ASSET_TYPES:
        return True
    return device_type == "bled2d" and bool(asset_type)


def _device_has_media_identity(device: BridgeDevice) -> bool:
    device_type = _normalized_device_type(device.device_type)
    asset_type = (
        _normalized_device_type(device.presentation.asset_type)
        if device.presentation
        else ""
    )
    if device_type in MEDIA_DEVICE_TYPES or asset_type in MEDIA_DEVICE_TYPES:
        return True
    haystack = " ".join(
        value.lower().replace("_", " ")
        for value in (device.name, device.device_type, asset_type)
        if isinstance(value, str)
    )
    return any(term in haystack for term in MEDIA_IDENTITY_TERMS)


def _device_has_media_playback_evidence(device: BridgeDevice) -> bool:
    if device_has_any_state(device, MEDIA_PLAYBACK_ATTRIBUTES):
        return True
    return any(
        safe_observed_control(control)
        and (
            control.attribute in MEDIA_PLAYBACK_ATTRIBUTES
            or control.capability in MEDIA_PLAYBACK_ATTRIBUTES
            or _control_mentions(
                control,
                "playback",
                "track",
                "media",
                "audioTrack",
            )
        )
        for control in device.controls.values()
    )


def uncontrolled_switch_state(device: BridgeDevice, state: BridgeState) -> bool:
    """A power state no switch, light, media, fan or climate entity shows.

    Without a safe toggle the state would otherwise appear nowhere in Home
    Assistant, so it is shown read-only (binary sensor), never controlled.
    """
    return (
        state.attribute == "switch"
        and state.value in {"on", "off"}
        and not is_readonly_appliance_switch(device)
        and not is_media_device(device)
        and not is_fan_device(device)
        and not is_climate_device(device)
        and control_kind(device, state) is None
    )


def catalog_power_commands(
    device: BridgeDevice, state: BridgeState
) -> tuple[BridgeCommandDescriptor, BridgeCommandDescriptor] | None:
    """The exact on/off catalog pair for a power state no observed toggle controls."""
    if not uncontrolled_switch_state(device, state):
        return None
    on = _air_conditioner_power_command(device, state, "on")
    off = _air_conditioner_power_command(device, state, "off")
    return (on, off) if on is not None and off is not None else None


def is_readonly_appliance_switch(device: BridgeDevice) -> bool:
    """Return whether appliance power must remain read-only state."""
    device_type = _normalized_device_type(device.device_type)
    asset_type = (
        _normalized_device_type(device.presentation.asset_type)
        if device.presentation
        else ""
    )
    return device_type in READ_ONLY_POWER_DEVICE_TYPES or asset_type in READ_ONLY_POWER_DEVICE_TYPES


def _normalized_device_type(value: str | None) -> str:
    return (value or "").strip().lower().replace("-", "_")


def _control_has_fan_semantics(control: BridgeControl) -> bool:
    if control.attribute in FAN_ATTRIBUTES or control.capability in FAN_ATTRIBUTES:
        return True
    return _text_has_fan_identity(
        control.control_id,
        control.label,
        control.capability,
        control.attribute,
        *control.commands,
    )


def _device_has_fan_identity(device: BridgeDevice) -> bool:
    return _text_has_fan_identity(device.name, device.device_type)


def _device_has_camera_identity(device: BridgeDevice) -> bool:
    device_type = _normalized_device_type(device.device_type)
    asset_type = (
        _normalized_device_type(device.presentation.asset_type)
        if device.presentation
        else ""
    )
    if device_type in CAMERA_DEVICE_TYPES or asset_type in CAMERA_DEVICE_TYPES:
        return True
    haystack = " ".join(
        value.lower()
        for value in (device.name, device.device_type, asset_type)
        if isinstance(value, str)
    )
    return any(term in haystack for term in CAMERA_IDENTITY_TERMS)


def _text_has_fan_identity(*values: str | None) -> bool:
    haystack = " ".join(value.lower() for value in values if isinstance(value, str))
    if not haystack:
        return False
    return any(term in haystack for term in FAN_IDENTITY_TERMS)


def _timestamp(value: str | None) -> datetime | None:
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo is not None and parsed.utcoffset() is not None else None
    except ValueError:
        return None
