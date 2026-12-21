"""Decide which registered entity IDs this integration may rename.

Home Assistant keeps an entity ID that the user changed without marking it: the
display name can stay at its default while only the ID was edited. The registry's
restore hints are no proof either, because they are rewritten on every start.

So an ID is ours to rename only when it is exactly the one this integration
generated last, which is recorded across restarts. Rows without a record (the
first start after an upgrade) are judged by the exact naming forms of current and
earlier releases, and everything that does not match one of them stays untouched.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from datetime import datetime
import re
from typing import Any

from .models import (
    BridgeDevice,
    BridgeInventory,
    SuggestedObjectId,
    device_naming_inputs,
    entity_unique_id,
    registry_row_key,
    secondary_switch_name_overrides,
    switch_name_overrides,
)
from .naming import (
    cached_slugify as slugify,
    canonical_entity_object_id,
    canonical_primary_control_object_id,
    state_object_id_name,
)


class EntityIdRecord:
    """The last entity ID generated for each row, and the device names behind it."""

    def __init__(
        self,
        data: object = None,
        on_change: Callable[[], None] | None = None,
    ) -> None:
        rows = data.get("rows") if isinstance(data, dict) else None
        self._rows: dict[str, tuple[str, str, str]] = {
            key: (value[0], value[1], value[2])
            for key, value in (rows.items() if isinstance(rows, dict) else ())
            if isinstance(key, str)
            and isinstance(value, (list, tuple))
            and len(value) == 3
            and all(isinstance(item, str) for item in value)
        }
        self._on_change = on_change

    def entity_id(self, key: str) -> str | None:
        """Return the generated entity ID, or None without a record."""
        value = self._rows.get(key)
        return value[0] if value is not None else None

    def names(self, key: str) -> tuple[str, str | None] | None:
        """Return the device and room name the recorded ID was built from."""
        value = self._rows.get(key)
        return (value[1], value[2] or None) if value is not None else None

    def set(self, key: str, entity_id: str, names: tuple[str, str | None]) -> None:
        """Remember what this integration generated for one row."""
        value = (entity_id, names[0], names[1] or "")
        if self._rows.get(key) != value:
            self._rows[key] = value
            self._changed()

    def move(self, old_key: str, new_key: str) -> None:
        """Follow a unique ID migration."""
        value = self._rows.pop(old_key, None)
        if value is not None:
            self._rows[new_key] = value
            self._changed()

    def keep_only(self, keys: Iterable[str]) -> None:
        """Forget rows that the registry no longer has."""
        gone = self._rows.keys() - set(keys)
        for key in gone:
            del self._rows[key]
        if gone:
            self._changed()

    def as_dict(self) -> dict[str, Any]:
        """Return the JSON shape that is written to storage."""
        return {"rows": {key: list(value) for key, value in self._rows.items()}}

    def _changed(self) -> None:
        if self._on_change is not None:
            self._on_change()


class EntityIdOwnership:
    """Rename permission for every row of one registry migration pass."""

    def __init__(
        self,
        inventory: BridgeInventory,
        room_slugs: Mapping[str, set[str]],
        *,
        record: EntityIdRecord | None = None,
        suggested: dict[str, SuggestedObjectId] | None = None,
        started_at: datetime | None = None,
        before_platforms: bool = False,
    ) -> None:
        self._inventory = inventory
        self._room_slugs = room_slugs
        self._record = record
        self._suggested = suggested if suggested is not None else {}
        self._started_at = started_at
        self._before_platforms = before_platforms
        self._renamed: set[str] = set()
        self._form_cache: dict[tuple[str, str], bool] = {}
        self._fallback_slugs: dict[str, str] = {}

    def adopt(self, entity_entry: object, device: BridgeDevice | None) -> None:
        """Record a row that still carries the ID its entity just suggested.

        A row that Home Assistant created in this run can also carry its own
        collision number. That is the only moment when such a ``_2`` can be told
        apart from a ``_2`` that the user chose.
        """
        key, entity_id = _row(entity_entry)
        suggestion = self._suggested.get(key)
        if (
            self._record is None
            or self._before_platforms
            or suggestion is None
            or device is None
        ):
            return
        object_id = entity_id.partition(".")[2]
        if object_id == suggestion.object_id or (
            self._record.entity_id(key) is None
            and self._created_in_this_run(entity_entry)
            and _numbered_from(object_id, suggestion.object_id)
        ):
            self._record.set(key, entity_id, suggestion.naming_inputs)

    def owns(self, entity_entry: object, device: BridgeDevice | None) -> bool:
        """Return whether the current entity ID was generated, not chosen."""
        if device is None:
            return False
        key, entity_id = _row(entity_entry)
        object_id = entity_id.partition(".")[2]
        fallback = self._fallback_slugs.get(device.device_id)
        if fallback is None:
            fallback = slugify(f"SmartThings device {device.device_id}")
            self._fallback_slugs[device.device_id] = fallback
        if fallback and (
            object_id == fallback or object_id.startswith(f"{fallback}_")
        ):
            return True
        if getattr(entity_entry, "name", None) is not None:
            return False
        if key in self._renamed:
            return True
        recorded = self._record.entity_id(key) if self._record is not None else None
        if recorded is not None:
            return recorded == entity_id
        cached = self._form_cache.get((key, entity_id))
        if cached is None:
            cached = self._has_generated_form(entity_entry, device, object_id)
            self._form_cache[(key, entity_id)] = cached
        return cached

    def movable(self, entity_entry: object, device: BridgeDevice | None) -> bool:
        """Return whether this pass may rename the row at all.

        Before the platforms are set up nobody knows yet what the entities will
        suggest, so rows with a record wait for the pass that follows.
        """
        if self._before_platforms and self._recorded(entity_entry):
            return False
        return self.owns(entity_entry, device)

    def needs_derived_id(
        self, entity_entry: object, device: BridgeDevice | None
    ) -> bool:
        """Return whether the ID must be derived from the inventory.

        That is the case for rows from earlier releases, for rows without a live
        entity and for devices that were renamed or moved while running.
        """
        if not self.movable(entity_entry, device):
            return False
        return not self._recorded(entity_entry) or not self._suggestion_is_current(
            entity_entry, device
        )

    def suggested_target(
        self, entity_entry: object, device: BridgeDevice | None
    ) -> str | None:
        """Return the live entity's own suggestion when the row should follow it.

        Two things move a recorded ID: the device got another name or room, or the
        row was created moments ago with a collision number that is already free
        again. An older number stays, because automations may refer to it by now.
        """
        if (
            self._record is None
            or not self._recorded(entity_entry)
            or not self._suggestion_is_current(entity_entry, device)
            or not self.movable(entity_entry, device)
        ):
            return None
        key, entity_id = _row(entity_entry)
        suggestion = self._suggested[key]
        domain, _, object_id = entity_id.partition(".")
        if object_id == suggestion.object_id:
            return None
        if self._record.names(key) == suggestion.naming_inputs and not (
            _numbered_from(object_id, suggestion.object_id)
            and self._created_in_this_run(entity_entry)
        ):
            return None
        return f"{domain}.{suggestion.object_id}"

    def renamed(
        self, entity_entry: object, device: BridgeDevice | None, new_entity_id: str
    ) -> None:
        """Keep a row that this pass renamed ours, now and after a restart."""
        key, _ = _row(entity_entry)
        self._renamed.add(key)
        if device is None:
            return
        names = device_naming_inputs(self._inventory, device)
        if self._record is not None:
            self._record.set(key, new_entity_id, names)
        suggestion = self._suggested.get(key)
        if suggestion is not None and suggestion.naming_inputs != names:
            # The live entity still carries the suggestion of its old name.
            self._suggested[key] = SuggestedObjectId(
                new_entity_id.partition(".")[2], names
            )

    def moved_unique_id(self, entity_entry: object, new_unique_id: str) -> None:
        """Follow a row whose unique ID was migrated."""
        if self._record is not None:
            self._record.move(
                _row(entity_entry)[0],
                registry_row_key(getattr(entity_entry, "domain", ""), new_unique_id),
            )

    def was_renamed(self, entity_entry: object) -> bool:
        """Return whether this pass renamed the row."""
        return _row(entity_entry)[0] in self._renamed

    def finish(
        self,
        rows: Iterable[tuple[object, BridgeDevice | None]],
        *,
        forget_missing: bool,
    ) -> None:
        """Record every row that has no record yet, once the entities exist."""
        if self._record is None or self._before_platforms:
            return
        keys: set[str] = set()
        for entity_entry, device in rows:
            key, entity_id = _row(entity_entry)
            keys.add(key)
            if device is None or self._recorded(entity_entry):
                continue
            suggestion = self._suggested.get(key)
            if self.owns(entity_entry, device):
                self._record.set(
                    key, entity_id, device_naming_inputs(self._inventory, device)
                )
            elif suggestion is not None:
                # Not the current ID: that is what marks it as the user's own.
                domain = entity_id.partition(".")[0]
                self._record.set(
                    key, f"{domain}.{suggestion.object_id}", suggestion.naming_inputs
                )
        if forget_missing:
            self._record.keep_only(keys)

    def _recorded(self, entity_entry: object) -> bool:
        return (
            self._record is not None
            and self._record.entity_id(_row(entity_entry)[0]) is not None
        )

    def _suggestion_is_current(
        self, entity_entry: object, device: BridgeDevice | None
    ) -> bool:
        suggestion = self._suggested.get(_row(entity_entry)[0])
        return (
            suggestion is not None
            and device is not None
            and suggestion.naming_inputs == device_naming_inputs(self._inventory, device)
        )

    def _created_in_this_run(self, entity_entry: object) -> bool:
        """A row restored from a deleted one keeps its old creation time."""
        created_at = getattr(entity_entry, "created_at", None)
        return (
            isinstance(created_at, datetime)
            and self._started_at is not None
            and created_at >= self._started_at
        )

    def _has_generated_form(
        self, entity_entry: object, device: BridgeDevice, object_id: str
    ) -> bool:
        """Return whether an unrecorded ID is one that a release generated."""
        prefixes = self._device_prefixes(entity_entry, device)
        suffixes = self._entity_suffixes(entity_entry, device)
        candidates = {object_id}
        parts = object_id.split("_")
        for size in range(1, len(parts) // 2 + 1):
            if parts[:size] == parts[size : size * 2]:
                candidates.add("_".join(parts[size:]))
        return any(
            candidate in prefixes
            or any(
                candidate == f"{prefix}_{suffix}"
                or (candidate == suffix and suffix.startswith(f"{prefix}_"))
                for prefix in prefixes
                for suffix in suffixes
            )
            for candidate in candidates
        )

    def _device_prefixes(self, entity_entry: object, device: BridgeDevice) -> set[str]:
        """Return the device part with and without its room, once or repeated."""
        prefixes = {
            prefix
            for prefix in (
                canonical_entity_object_id(self._inventory, device),
                canonical_primary_control_object_id(self._inventory, device),
                slugify(device.name),
            )
            if prefix
        }
        rooms = self._room_slugs.get(device.device_id, set()) | self._room_slugs.get(
            str(getattr(entity_entry, "device_id", None) or ""), set()
        )
        for room in rooms:
            for prefix in tuple(prefixes):
                prefixes.add(f"{room}_{prefix}")
                if prefix.startswith(f"{room}_"):
                    prefixes.add(prefix[len(room) + 1 :])
        return prefixes

    def _entity_suffixes(self, entity_entry: object, device: BridgeDevice) -> set[str]:
        """Return the entity part from its names, attribute or unique ID."""
        unique_id = str(getattr(entity_entry, "unique_id", ""))
        values: list[object] = [
            getattr(entity_entry, "original_name", None),
            getattr(entity_entry, "object_id_base", None),
        ]
        state = next(
            (
                item
                for item in device.states.values()
                # Early releases repeated the attribute at the end.
                if (current := entity_unique_id(device.device_id, item)) == unique_id
                or f"{current}_{item.attribute}" == unique_id
            ),
            None,
        )
        if state is not None:
            values += [
                state_object_id_name(self._inventory, device, state),
                re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", state.attribute),
                state.attribute,
            ]
            if state.attribute == "switch":
                values += [
                    secondary_switch_name_overrides(device).get(state.key),
                    switch_name_overrides(device).get(state.key),
                ]
        elif unique_id.startswith(f"{device.device_id}_"):
            values.append(unique_id[len(device.device_id) + 1 :])
            if "refresh" in unique_id:
                values.append("refresh")
        return {
            slug
            for value in values
            if isinstance(value, str) and value.strip() and (slug := slugify(value))
        }


def _row(entity_entry: object) -> tuple[str, str]:
    """Return the record key and the entity ID of one registry row."""
    return (
        registry_row_key(
            getattr(entity_entry, "domain", ""), getattr(entity_entry, "unique_id", "")
        ),
        str(getattr(entity_entry, "entity_id", "")),
    )


def _numbered_from(object_id: str, base: str) -> bool:
    """Return whether an ID is the base plus a Home Assistant collision number."""
    prefix = f"{base}_"
    number = object_id[len(prefix) :] if object_id.startswith(prefix) else ""
    return number.isdecimal() and not number.startswith("0") and int(number) >= 2


