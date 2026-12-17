"""Bounded HvacRemoteMap schema for vehicleHvacRemoteSwitch.on; never arbitrary objects."""
from __future__ import annotations

from math import isfinite
from typing import Any

_PROPERTIES = ("ignitionDuration", "temperature", "defog")
_OBJECT_KEYS = {"type", "properties", "required", "additionalProperties"}


def _number(value: Any) -> bool:
    return type(value) in (int, float) and isfinite(value)


def _bounded(raw: Any, types: set[str]) -> dict[str, Any] | None:
    if (not isinstance(raw, dict) or set(raw) != {"type", "minimum", "maximum"}
            or raw["type"] not in types or not _number(raw["minimum"]) or not _number(raw["maximum"])
            or raw["minimum"] > raw["maximum"]):
        return None
    return {"type": raw["type"], "minimum": raw["minimum"], "maximum": raw["maximum"]}


def _string_enum(raw: Any, allowed: set[str]) -> dict[str, Any] | None:
    if (not isinstance(raw, dict) or set(raw) != {"type", "enum"} or raw["type"] != "string"
            or not isinstance(raw["enum"], list) or not raw["enum"]
            or len(set(map(str, raw["enum"]))) != len(raw["enum"])
            or any(not isinstance(item, str) or item not in allowed for item in raw["enum"])):
        return None
    return {"type": "string", "enum": list(raw["enum"])}


def _temperature(raw: Any) -> dict[str, Any] | None:
    if (not isinstance(raw, dict) or set(raw) != _OBJECT_KEYS or raw["type"] != "object"
            or raw["additionalProperties"] is not False or not isinstance(raw["properties"], dict)
            or set(raw["properties"]) != {"value", "unit"}
            or not isinstance(raw["required"], list) or sorted(raw["required"]) != ["unit", "value"]):
        return None
    value = _bounded(raw["properties"]["value"], {"number", "integer"})
    unit = _string_enum(raw["properties"]["unit"], {"F", "C"})
    if value is None or unit is None:
        return None
    return {"type": "object", "properties": {"value": value, "unit": unit},
            "required": ["value", "unit"], "additionalProperties": False}


def parse_hvac_remote_schema(raw: Any) -> dict[str, Any] | None:
    """Accept only the Bridge's normalized HvacRemoteMap; anything else fails closed."""
    if (not isinstance(raw, dict) or set(raw) != _OBJECT_KEYS or raw["type"] != "object"
            or raw["additionalProperties"] is not False or not isinstance(raw["properties"], dict)
            or not raw["properties"] or not set(raw["properties"]).issubset(_PROPERTIES)
            or not isinstance(raw["required"], list)
            or any(not isinstance(key, str) or key not in raw["properties"] for key in raw["required"])
            or len(set(raw["required"])) != len(raw["required"])):
        return None
    properties: dict[str, Any] = {}
    for key in _PROPERTIES:
        if key not in raw["properties"]:
            continue
        schema = raw["properties"][key]
        if key == "ignitionDuration":
            parsed = _bounded(schema, {"integer"})
            if parsed is not None and (parsed["minimum"] < 0 or parsed["maximum"] > 100):
                parsed = None
        elif key == "temperature":
            parsed = _temperature(schema)
        else:
            parsed = _string_enum(schema, {"on", "off"})
        if parsed is None:
            return None
        properties[key] = parsed
    return {"type": "object", "properties": properties,
            "required": list(raw["required"]), "additionalProperties": False}


def valid_hvac_remote_argument(schema: Any, value: Any) -> bool:
    """Validate one hvacRemote object against a normalized schema."""
    parsed = parse_hvac_remote_schema(schema)
    if parsed is None or not isinstance(value, dict):
        return False
    properties = parsed["properties"]
    if not set(value).issubset(properties) or not set(parsed["required"]).issubset(value):
        return False
    for key, item in value.items():
        rule = properties[key]
        if key == "temperature":
            if not isinstance(item, dict) or set(item) != {"value", "unit"}:
                return False
            number = rule["properties"]["value"]
            if (not _number(item["value"]) or isinstance(item["value"], bool)
                    or (number["type"] == "integer" and not isinstance(item["value"], int))
                    or not number["minimum"] <= item["value"] <= number["maximum"]
                    or item["unit"] not in rule["properties"]["unit"]["enum"]):
                return False
        elif key == "ignitionDuration":
            if (type(item) is not int or not rule["minimum"] <= item <= rule["maximum"]):
                return False
        elif item not in rule["enum"]:
            return False
    return True
