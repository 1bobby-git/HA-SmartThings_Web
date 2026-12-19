"""Climate entities for SmartThings Web."""

from __future__ import annotations

from typing import Any

from homeassistant.components.climate import ClimateEntity, ClimateEntityFeature, HVACMode
from homeassistant.const import UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartThingsWebConfigEntry
from .bridge_client import BridgeClientError, bridge_error_message
from .entity import SmartThingsWebDeviceEntity
from .models import (
    AirConditionerBinding,
    BridgeCommandDescriptor,
    BridgeControl,
    BridgeDevice,
    BridgeState,
    SmartThingsWebRuntime,
    air_conditioner_binding,
    air_conditioner_component_state,
    air_conditioner_sibling,
    climate_controls,
    finite_number,
    is_climate_device,
    primary_state_attributes,
    token_values,
)


MODE_TO_HVAC = {
    "auto": HVACMode.AUTO,
    "cool": HVACMode.COOL,
    "dry": HVACMode.DRY,
    "eco": HVACMode.AUTO,
    "fan": HVACMode.FAN_ONLY,
    "fan_only": HVACMode.FAN_ONLY,
    "fanonly": HVACMode.FAN_ONLY,
    "heat": HVACMode.HEAT,
    "off": HVACMode.OFF,
}

TEMPERATURE_ATTRIBUTES = {
    "coolingSetpoint",
    "heatingSetpoint",
    "targetTemperature",
}

CLIMATE_EXTRA_ATTRIBUTES = {
    "coolingSetpoint",
    "heatingSetpoint",
    "supportedThermostatModes",
    "targetTemperature",
    "thermostatMode",
}

# SmartThings airConditionerMode values, normalized with _normalize_mode.
# Listed per HVAC mode in the order the plain option is preferred when one
# unit offers several (for example "cool" before "coolClean").
AC_HVAC_OPTIONS: dict[HVACMode, tuple[str, ...]] = {
    HVACMode.AUTO: ("auto",),
    HVACMode.COOL: ("cool", "coolclean"),
    HVACMode.DRY: ("dry", "dryclean"),
    HVACMode.FAN_ONLY: ("fanonly", "fan_only", "fan", "wind"),
    HVACMode.HEAT: ("heat", "heatclean"),
}

AC_MODE_TO_HVAC = {
    option: hvac_mode
    for hvac_mode, options in AC_HVAC_OPTIONS.items()
    for option in options
}

AC_EXTRA_ATTRIBUTES = {
    "airConditionerMode",
    "availableAcFanModes",
    "availableAcModes",
    "coolingSetpoint",
    "coolingSetpointRange",
    "fanMode",
    "supportedAcFanModes",
    "supportedAcModes",
}

AC_DEFAULT_SETPOINT_RANGES = {
    UnitOfTemperature.CELSIUS: (16.0, 30.0),
    UnitOfTemperature.FAHRENHEIT: (60.0, 86.0),
}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: SmartThingsWebConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Create climate entities and discover new ones from inventory pushes."""
    runtime = entry.runtime_data
    known: set[str] = set()

    def discover() -> None:
        entities = []
        for device in runtime.inventory.devices.values():
            if device.location_id != runtime.location_id or not (
                is_climate_device(device) or air_conditioner_binding(device) is not None
            ):
                continue
            unique_id = f"{device.device_id}_climate"
            if unique_id in known:
                continue
            known.add(unique_id)
            entities.append(SmartThingsWebClimate(runtime, device))
        if entities:
            async_add_entities(entities)

    discover()
    entry.async_on_unload(runtime.subscribe(discover))


class SmartThingsWebClimate(SmartThingsWebDeviceEntity, ClimateEntity):
    """One thermostat-like or air-conditioner SmartThings device."""

    _attr_temperature_unit = UnitOfTemperature.CELSIUS
    _attr_target_temperature_step = 0.5
    # Power is advertised only through the exact TURN_ON/TURN_OFF features.
    _enable_turn_on_off_backwards_compatibility = False

    def __init__(self, runtime: SmartThingsWebRuntime, device: BridgeDevice) -> None:
        super().__init__(runtime, device, "climate", None)

    def _air_conditioner(self) -> AirConditionerBinding | None:
        """Resolve the AC bindings from the latest snapshot on every access.

        The Advanced catalog can arrive after the first inventory push, so the
        same entity switches to the air-conditioner path once it is exact.
        """
        return air_conditioner_binding(self.bridge_device)

    @property
    def available(self) -> bool:
        """Require an online device with exact climate or AC evidence."""
        device = self.bridge_device
        if device is None or not device.online:
            return False
        return self._air_conditioner() is not None or is_climate_device(device)

    @property
    def supported_features(self) -> ClimateEntityFeature:
        """Expose only climate actions backed by observed controls."""
        binding = self._air_conditioner()
        if binding is not None:
            return _ac_features(self.bridge_device, binding)
        controls = climate_controls(self.bridge_device) if self.bridge_device else []
        features = ClimateEntityFeature(0)
        if _temperature_control(controls, self.hvac_mode) is not None:
            features |= ClimateEntityFeature.TARGET_TEMPERATURE
        return features

    @property
    def temperature_unit(self) -> str:
        """Return the unit reported by the AC setpoint, Celsius otherwise."""
        binding = self._air_conditioner()
        if binding is not None:
            return _ac_temperature_unit(binding)
        return self._attr_temperature_unit

    @property
    def target_temperature_step(self) -> float | None:
        """Return the AC setpoint step, or the thermostat default."""
        binding = self._air_conditioner()
        if binding is not None:
            bounds = _ac_setpoint_bounds(self.bridge_device, binding)
            return bounds[2] if bounds is not None else None
        return self._attr_target_temperature_step

    @property
    def min_temp(self) -> float:
        """Return the AC setpoint minimum, or the HA default."""
        binding = self._air_conditioner()
        bounds = (
            _ac_setpoint_bounds(self.bridge_device, binding) if binding is not None else None
        )
        return bounds[0] if bounds is not None else super().min_temp

    @property
    def max_temp(self) -> float:
        """Return the AC setpoint maximum, or the HA default."""
        binding = self._air_conditioner()
        bounds = (
            _ac_setpoint_bounds(self.bridge_device, binding) if binding is not None else None
        )
        return bounds[1] if bounds is not None else super().max_temp

    @property
    def hvac_modes(self) -> list[HVACMode]:
        """Return supported thermostat or air-conditioner modes."""
        binding = self._air_conditioner()
        if binding is not None:
            modes = list(_ac_mode_options(self.bridge_device, binding))
            if binding.has_power:
                modes.insert(0, HVACMode.OFF)
            return modes
        modes = _mode_options(self.bridge_device)
        values = [MODE_TO_HVAC[mode] for mode in modes if mode in MODE_TO_HVAC]
        return values or [HVACMode.OFF]

    @property
    def hvac_mode(self) -> HVACMode | None:
        """Return current thermostat or air-conditioner mode."""
        binding = self._air_conditioner()
        if binding is not None:
            if _ac_power(binding) is False:
                return HVACMode.OFF
            return AC_MODE_TO_HVAC.get(_normalize_mode(binding.mode_state.value))
        value = _state_value(self.bridge_device, "thermostatMode")
        return MODE_TO_HVAC.get(_normalize_mode(value)) if value is not None else None

    @property
    def current_temperature(self) -> float | None:
        """Return current temperature."""
        binding = self._air_conditioner()
        if binding is not None:
            state = air_conditioner_component_state(
                self.bridge_device, binding.mode_state.component, "temperature"
            )
            return _numeric_value(state.value) if state is not None else None
        return _numeric_state(self.bridge_device, "temperature")

    @property
    def target_temperature(self) -> float | None:
        """Return pushed target/setpoint temperature."""
        binding = self._air_conditioner()
        if binding is not None:
            state = binding.setpoint_state
            return _numeric_value(state.value) if state is not None else None
        for attribute in ("targetTemperature", "coolingSetpoint", "heatingSetpoint"):
            value = _numeric_state(self.bridge_device, attribute)
            if value is not None:
                return value
        return None

    @property
    def fan_modes(self) -> list[str] | None:
        """Return the AC fan speeds the unit reports as supported."""
        binding = self._air_conditioner()
        if binding is None:
            return None
        return _ac_fan_options(self.bridge_device, binding) or None

    @property
    def fan_mode(self) -> str | None:
        """Return the current AC fan speed."""
        binding = self._air_conditioner()
        if binding is None or binding.fan_state is None:
            return None
        value = binding.fan_state.value
        return value if isinstance(value, str) and value else None

    @property
    def extra_state_attributes(self) -> dict[str, object]:
        """Keep pushed thermostat or AC metadata on the primary climate entity."""
        device = self.bridge_device
        if device is None:
            return {}
        binding = self._air_conditioner()
        if binding is not None:
            return primary_state_attributes(
                device, AC_EXTRA_ATTRIBUTES, component=binding.mode_state.component
            )
        return primary_state_attributes(device, CLIMATE_EXTRA_ATTRIBUTES)

    async def async_set_hvac_mode(self, hvac_mode: HVACMode) -> None:
        """Set thermostat or AC mode without optimistic state mutation."""
        binding = self._air_conditioner()
        if binding is not None:
            await self._async_set_ac_hvac_mode(binding, hvac_mode)
            return
        controls = climate_controls(self.bridge_device) if self.bridge_device else []
        control = _mode_control(controls)
        if control is None:
            raise HomeAssistantError("SmartThings Web climate mode control is unavailable")
        bridge_mode = _bridge_mode_for_hvac(control, hvac_mode)
        if bridge_mode is None:
            raise HomeAssistantError("SmartThings Web climate mode is unavailable")
        await self._execute(control, "setOption", [bridge_mode])

    async def async_set_temperature(self, **kwargs: Any) -> None:
        """Set target temperature without optimistic state mutation."""
        temperature = kwargs.get("temperature")
        if isinstance(temperature, bool) or not isinstance(temperature, (int, float)):
            raise HomeAssistantError("SmartThings Web climate temperature is invalid")
        binding = self._air_conditioner()
        if binding is not None:
            await self._async_set_ac_temperature(
                binding, float(temperature), kwargs.get("hvac_mode")
            )
            return
        controls = climate_controls(self.bridge_device) if self.bridge_device else []
        control = _temperature_control(controls, self.hvac_mode)
        if control is None:
            raise HomeAssistantError("SmartThings Web climate temperature control is unavailable")
        await self._execute(control, "setNumber", [float(temperature)])

    async def async_set_fan_mode(self, fan_mode: str) -> None:
        """Set the AC fan speed to one exact supported option."""
        binding = self._air_conditioner()
        if binding is None or binding.fan_state is None or binding.fan_command is None:
            raise HomeAssistantError("SmartThings Web climate fan mode control is unavailable")
        option = _exact_option(_ac_fan_options(self.bridge_device, binding), fan_mode)
        if option is None:
            raise HomeAssistantError("SmartThings Web climate fan mode is unavailable")
        await self._execute_descriptor(binding.fan_command, binding.fan_state, [option])

    async def async_turn_on(self) -> None:
        """Turn the air conditioner on through its exact power command."""
        binding = self._air_conditioner()
        if binding is None or not binding.has_power:
            raise HomeAssistantError("SmartThings Web climate power control is unavailable")
        await self._async_ac_power(binding, True)

    async def async_turn_off(self) -> None:
        """Turn the air conditioner off through its exact power command."""
        binding = self._air_conditioner()
        if binding is None or not binding.has_power:
            raise HomeAssistantError("SmartThings Web climate power control is unavailable")
        await self._async_ac_power(binding, False)

    async def _async_ac_power(self, binding: AirConditionerBinding, on: bool) -> None:
        command = "on" if on else "off"
        if binding.power_control is not None:
            await self._execute(binding.power_control, command, [])
            return
        descriptor = binding.power_on_command if on else binding.power_off_command
        await self._execute_descriptor(descriptor, binding.power_state, [])

    async def _async_set_ac_hvac_mode(
        self, binding: AirConditionerBinding, hvac_mode: HVACMode
    ) -> None:
        if hvac_mode == HVACMode.OFF:
            if not binding.has_power:
                raise HomeAssistantError("SmartThings Web climate power control is unavailable")
            await self._async_ac_power(binding, False)
            return
        option = _ac_mode_options(self.bridge_device, binding).get(hvac_mode)
        if option is None:
            raise HomeAssistantError("SmartThings Web climate mode is unavailable")
        if binding.has_power and _ac_power(binding) is not True:
            # Samsung units ignore or reject a mode change while switched off.
            await self._async_ac_power(binding, True)
        await self._execute_descriptor(binding.mode_command, binding.mode_state, [option])

    async def _async_set_ac_temperature(
        self,
        binding: AirConditionerBinding,
        temperature: float,
        hvac_mode: object,
    ) -> None:
        if binding.setpoint_state is None or binding.setpoint_command is None:
            raise HomeAssistantError("SmartThings Web climate temperature control is unavailable")
        bounds = _ac_setpoint_bounds(self.bridge_device, binding)
        if bounds is None or not bounds[0] <= temperature <= bounds[1]:
            raise HomeAssistantError("SmartThings Web climate temperature is out of range")
        value: float | int = temperature
        if float(temperature).is_integer():
            value = int(temperature)
        elif binding.setpoint_command.arguments[0].schema.get("type") == "integer":
            raise HomeAssistantError("SmartThings Web climate temperature is invalid")
        if hvac_mode is not None:
            try:
                requested = HVACMode(hvac_mode)
            except ValueError as err:
                raise HomeAssistantError("SmartThings Web climate mode is unavailable") from err
            await self._async_set_ac_hvac_mode(binding, requested)
            binding = self._air_conditioner() or binding
        await self._execute_descriptor(
            binding.setpoint_command, binding.setpoint_state, [value]
        )

    async def _execute(
        self, control: BridgeControl, fallback_command: str, arguments: list[object]
    ) -> None:
        try:
            await self.runtime.client.async_execute_command(
                target_type="device",
                target_id=self.device_id,
                component=control.component,
                capability=control.capability,
                attribute=control.attribute,
                control_id=control.control_id,
                control_label=control.label,
                command=fallback_command,
                arguments=arguments,
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("climate command", err)) from err

    async def _execute_descriptor(
        self,
        descriptor: BridgeCommandDescriptor | None,
        state: BridgeState | None,
        arguments: list[object],
    ) -> None:
        if descriptor is None or state is None:
            raise HomeAssistantError("SmartThings Web climate command is unavailable")
        try:
            await self.runtime.client.async_execute_command(
                target_type="device",
                target_id=self.device_id,
                component=descriptor.component,
                capability=descriptor.capability,
                attribute=state.attribute,
                command=descriptor.command,
                arguments=arguments,
                require_advanced=True,
                confirm=True,
            )
        except BridgeClientError as err:
            raise HomeAssistantError(bridge_error_message("climate command", err)) from err


def _ac_features(
    device: BridgeDevice | None, binding: AirConditionerBinding
) -> ClimateEntityFeature:
    features = ClimateEntityFeature(0)
    if (
        binding.setpoint_command is not None
        and _ac_setpoint_bounds(device, binding) is not None
    ):
        features |= ClimateEntityFeature.TARGET_TEMPERATURE
    if binding.fan_command is not None and _ac_fan_options(device, binding):
        features |= ClimateEntityFeature.FAN_MODE
    if binding.has_power:
        features |= ClimateEntityFeature.TURN_ON | ClimateEntityFeature.TURN_OFF
    return features


def _ac_power(binding: AirConditionerBinding) -> bool | None:
    if binding.power_state is None:
        return None
    value = binding.power_state.value
    if isinstance(value, str) and value.strip().lower() in {"on", "off"}:
        return value.strip().lower() == "on"
    return None


def _ac_supported_values(
    device: BridgeDevice | None,
    state: BridgeState,
    supported_attribute: str,
    available_attribute: str,
    descriptor: BridgeCommandDescriptor,
) -> list[str]:
    values: list[str] = []
    for attribute in (supported_attribute, available_attribute):
        sibling = air_conditioner_sibling(device, state, attribute)
        values = token_values(sibling.value) if sibling is not None else []
        if values:
            break
    enum = descriptor.arguments[0].schema.get("enum")
    if isinstance(enum, list):
        allowed = {item for item in enum if isinstance(item, str)}
        values = [value for value in values if value in allowed]
    unique: list[str] = []
    for value in values:
        if value and value not in unique:
            unique.append(value)
    return unique


def _ac_mode_options(
    device: BridgeDevice | None, binding: AirConditionerBinding
) -> dict[HVACMode, str]:
    """Map each supported HVAC mode to the exact SmartThings option to send."""
    options = _ac_supported_values(
        device,
        binding.mode_state,
        "supportedAcModes",
        "availableAcModes",
        binding.mode_command,
    )
    normalized = {_normalize_mode(option): option for option in options}
    order: list[HVACMode] = []
    for option in options:
        hvac_mode = AC_MODE_TO_HVAC.get(_normalize_mode(option))
        if hvac_mode is not None and hvac_mode not in order:
            order.append(hvac_mode)
    result: dict[HVACMode, str] = {}
    for hvac_mode in order:
        for candidate in AC_HVAC_OPTIONS[hvac_mode]:
            if candidate in normalized:
                result[hvac_mode] = normalized[candidate]
                break
    return result


def _ac_fan_options(
    device: BridgeDevice | None, binding: AirConditionerBinding
) -> list[str]:
    if binding.fan_state is None or binding.fan_command is None:
        return []
    return _ac_supported_values(
        device,
        binding.fan_state,
        "supportedAcFanModes",
        "availableAcFanModes",
        binding.fan_command,
    )


def _ac_temperature_unit(binding: AirConditionerBinding) -> str:
    unit = binding.setpoint_state.unit if binding.setpoint_state is not None else None
    if isinstance(unit, str) and unit.strip().upper().lstrip("°") == "F":
        return UnitOfTemperature.FAHRENHEIT
    return UnitOfTemperature.CELSIUS


def _ac_setpoint_bounds(
    device: BridgeDevice | None, binding: AirConditionerBinding
) -> tuple[float, float, float] | None:
    """Return (minimum, maximum, step) for the AC cooling setpoint."""
    state = binding.setpoint_state
    if state is None or binding.setpoint_command is None:
        return None
    minimum = maximum = None
    step = 1.0
    range_state = air_conditioner_sibling(device, state, "coolingSetpointRange")
    value = range_state.value if range_state is not None else None
    if isinstance(value, dict):
        low = value.get("minimum", value.get("min"))
        high = value.get("maximum", value.get("max"))
        if finite_number(low) and finite_number(high) and low < high:
            minimum, maximum = float(low), float(high)
            interval = value.get("step")
            if finite_number(interval) and interval > 0:
                step = float(interval)
    if minimum is None:
        low_state = air_conditioner_component_state(
            device, state.component, "minimumSetpoint"
        )
        high_state = air_conditioner_component_state(
            device, state.component, "maximumSetpoint"
        )
        low = low_state.value if low_state is not None else None
        high = high_state.value if high_state is not None else None
        if finite_number(low) and finite_number(high) and low < high:
            minimum, maximum = float(low), float(high)
    if minimum is None or maximum is None:
        minimum, maximum = AC_DEFAULT_SETPOINT_RANGES[_ac_temperature_unit(binding)]
    schema = binding.setpoint_command.arguments[0].schema
    schema_min = schema.get("minimum")
    schema_max = schema.get("maximum")
    if finite_number(schema_min):
        minimum = max(minimum, float(schema_min))
    if finite_number(schema_max):
        maximum = min(maximum, float(schema_max))
    if minimum >= maximum:
        return None
    return minimum, maximum, step


def _exact_option(options: list[str], requested: str) -> str | None:
    if requested in options:
        return requested
    folded = [option for option in options if option.lower() == requested.lower()]
    return folded[0] if len(folded) == 1 else None


def _numeric_value(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if finite_number(value) else None


def _mode_options(device: BridgeDevice | None) -> list[str]:
    if device is None:
        return []
    for control in climate_controls(device):
        if control.attribute == "thermostatMode" and control.options:
            return [_normalize_mode(value) for value in control.options]
    return []


def _mode_control(controls: list[BridgeControl]) -> BridgeControl | None:
    matches = [
        control
        for control in controls
        if control.kind == "enumerated" and control.attribute == "thermostatMode"
    ]
    return matches[0] if len(matches) == 1 else None


def _bridge_mode_for_hvac(control: BridgeControl, hvac_mode: HVACMode) -> str | None:
    """Return the exact observed SmartThings option for one HA HVAC mode."""
    return next(
        (
            option
            for option in control.options
            if MODE_TO_HVAC.get(_normalize_mode(option)) == hvac_mode
        ),
        None,
    )


def _temperature_control(
    controls: list[BridgeControl], hvac_mode: HVACMode | None = None
) -> BridgeControl | None:
    candidates = [
        control
        for control in controls
        if control.kind == "slider" and control.attribute in TEMPERATURE_ATTRIBUTES
    ]
    target = [
        control for control in candidates if control.attribute == "targetTemperature"
    ]
    if len(target) == 1:
        return target[0]
    if len(target) > 1:
        return None
    mode_attribute = {
        HVACMode.COOL: "coolingSetpoint",
        HVACMode.HEAT: "heatingSetpoint",
    }.get(hvac_mode)
    if mode_attribute is not None:
        matches = [
            control for control in candidates if control.attribute == mode_attribute
        ]
        return matches[0] if len(matches) == 1 else None
    return candidates[0] if len(candidates) == 1 else None


def _state_value(device: BridgeDevice | None, attribute: str) -> object | None:
    if device is None:
        return None
    for state in device.states.values():
        if state.attribute == attribute:
            return state.value
    return None


def _numeric_state(device: BridgeDevice | None, attribute: str) -> float | None:
    value = _state_value(device, attribute)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _normalize_mode(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return value.lower().replace(" ", "_").replace("-", "_")
