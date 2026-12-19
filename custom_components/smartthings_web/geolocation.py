"""SmartThings ``geolocation`` capability (for example SmartTag and phones).

SmartThings leaves this capability empty for tags. From 1.8.86 the Bridge
fills it from the Find position that the Advanced web reads (an unofficial
endpoint that may change). A tracker is offered only once one component
reports a real latitude/longitude pair; ``valid`` false marks a stale position.
"""

from __future__ import annotations

from dataclasses import dataclass
import math

from .models import GEOLOCATION_TRACKER_ATTRIBUTES, BridgeDevice, BridgeState

GEOLOCATION_ROLE = "geolocation"
GEOLOCATION_ATTRIBUTES = GEOLOCATION_TRACKER_ATTRIBUTES


@dataclass(frozen=True)
class Geolocation:
    """One validated position read from a geolocation component."""

    latitude: float
    longitude: float
    accuracy: int | None
    attributes: dict[str, object]


def _geolocation_states(device: BridgeDevice, component: str) -> dict[str, BridgeState]:
    states: dict[str, BridgeState] = {}
    for state in device.states.values():
        if (
            state.component == component
            and state.capability_role == GEOLOCATION_ROLE
            and state.attribute in GEOLOCATION_ATTRIBUTES
        ):
            if state.attribute in states:
                # The same attribute twice on one component is ambiguous.
                return {}
            states[state.attribute] = state
    return states


def geolocation_components(device: BridgeDevice | None) -> list[str]:
    """Return components whose geolocation capability publishes both coordinates."""
    if device is None:
        return []
    components = sorted({
        state.component
        for state in device.states.values()
        if state.capability_role == GEOLOCATION_ROLE and state.attribute == "latitude"
    })
    return [
        component
        for component in components
        if {"latitude", "longitude"} <= set(_geolocation_states(device, component))
    ]


def tracker_suffix(device: BridgeDevice, component: str) -> str:
    """Return the stable entity suffix; the main component keeps a short one."""
    roles = {
        (state.component_role or "").strip().lower()
        for state in device.states.values()
        if state.component == component
    }
    return "geolocation" if roles == {"main"} else f"{component}_geolocation"


def _coordinate(value: object, limit: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or abs(number) > limit:
        return None
    return number


def device_geolocation(device: BridgeDevice | None, component: str) -> Geolocation | None:
    """Return the validated position of one component, or None if unknown."""
    if device is None:
        return None
    states = _geolocation_states(device, component)
    if "latitude" not in states or "longitude" not in states:
        return None
    latitude = _coordinate(states["latitude"].value, 90.0)
    longitude = _coordinate(states["longitude"].value, 180.0)
    if latitude is None or longitude is None or (latitude == 0.0 and longitude == 0.0):
        # 0,0 is the placeholder an empty capability reports, not a position.
        return None
    accuracy = None
    if "accuracy" in states:
        raw = states["accuracy"].value
        if not isinstance(raw, bool) and isinstance(raw, (int, float)) and math.isfinite(raw) and raw >= 0:
            accuracy = round(raw)
    attributes: dict[str, object] = {}
    for attribute, key in (
        ("method", "method"),
        ("lastUpdateTime", "last_update_time"),
        ("heading", "heading"),
        ("speed", "speed"),
        ("altitudeAccuracy", "altitude_accuracy"),
    ):
        state = states.get(attribute)
        if state is None or state.value is None:
            continue
        value = state.value
        if isinstance(value, bool) or not isinstance(value, (str, int, float)):
            continue
        if isinstance(value, float) and not math.isfinite(value):
            continue
        attributes[key] = value
    valid = states.get("valid")
    if valid is not None and isinstance(valid.value, bool):
        attributes["valid"] = valid.value
    return Geolocation(latitude, longitude, accuracy, attributes)
