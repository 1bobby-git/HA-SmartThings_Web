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
    ThermostatBinding,
    air_conditioner_binding,
    air_conditioner_component_state,
    air_conditioner_sibling,
    climate_controls,
    finite_number,
    is_climate_device,
    primary_state_attributes,
    thermostat_binding,
    token_values,
)

# Home Assistant renamed the climate temperature members to ``native_*`` and
# reports subclasses that still provide the old names. Older cores only read the
# old names, so exactly one set is defined below.
_NATIVE_TEMPERATURE_API = hasattr(ClimateEntity, "native_temperature_unit")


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

# SmartThings thermostatMode values, normalized with _normalize_mode, for
# thermostats whose supported modes are known. Listed per HVAC mode in the order
# the plain option is preferred when a thermostat offers several.
THERMOSTAT_HVAC_OPTIONS: dict[HVACMode, tuple[str, ...]] = {
    HVACMode.OFF: ("off",),
    HVACMode.HEAT: ("heat", "emergency_heat", "emergencyheat"),
    HVACMode.COOL: ("cool",),
    HVACMode.AUTO: ("auto", "eco", "rush_hour", "rushhour"),
    HVACMode.DRY: ("dry",),
    HVACMode.FAN_ONLY: ("fanonly", "fan_only", "fan"),
}

THERMOSTAT_MODE_TO_HVAC = {
    option: hvac_mode
    for hvac_mode, options in THERMOSTAT_HVAC_OPTIONS.items()
    for option in options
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
        device = self.bridge_device
        controls = climate_controls(device) if device else []
        features = ClimateEntityFeature(0)
        if (
            _temperature_control(controls, self.hvac_mode) is not None
            or _thermostat_setpoint(thermostat_binding(device), self.hvac_mode) is not None
        ):
            features |= ClimateEntityFeature.TARGET_TEMPERATURE
        if self._thermostat_can_turn_off():
            features |= ClimateEntityFeature.TURN_OFF
            if self._thermostat_turn_on_mode() is not None:
                features |= ClimateEntityFeature.TURN_ON
        return features

    def _reported_temperature_unit(self) -> str:
        """Return the unit reported by the AC setpoint, Celsius otherwise."""
        binding = self._air_conditioner()
        if binding is not None:
            return _ac_temperature_unit(binding)
        return UnitOfTemperature.CELSIUS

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
        options = _thermostat_mode_options(self.bridge_device)
        if options is not None:
            return list(options)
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
        thermostat = thermostat_binding(self.bridge_device)
        if thermostat is not None:
            return THERMOSTAT_MODE_TO_HVAC.get(_normalize_mode(thermostat.mode_state.value))
        value = _state_value(self.bridge_device, "thermostatMode")
        return MODE_TO_HVAC.get(_normalize_mode(value)) if value is not None else None

    def _reported_current_temperature(self) -> float | None:
        """Return current temperature."""
        binding = self._air_conditioner()
        if binding is not None:
            state = air_conditioner_component_state(
                self.bridge_device, binding.mode_state.component, "temperature"
            )
            return _numeric_value(state.value) if state is not None else None
        thermostat = thermostat_binding(self.bridge_device)
        if thermostat is not None:
            state = air_conditioner_component_state(
                self.bridge_device, thermostat.mode_state.component, "temperature"
            )
            value = _numeric_value(state.value) if state is not None else None
            if value is not None:
                return value
        return _numeric_state(self.bridge_device, "temperature")

    def _reported_target_temperature(self) -> float | None:
        """Return pushed target/setpoint temperature."""
        binding = self._air_conditioner()
        if binding is not None:
            state = binding.setpoint_state
            return _numeric_value(state.value) if state is not None else None
        value = _numeric_state(self.bridge_device, "targetTemperature")
        if value is not None:
            return value
        thermostat = thermostat_binding(self.bridge_device)
        if thermostat is not None:
            state = {
                HVACMode.HEAT: thermostat.heating_state,
                HVACMode.COOL: thermostat.cooling_state,
            }.get(self.hvac_mode)
            value = _numeric_value(state.value) if state is not None else None
            if value is not None:
                return value
        for attribute in ("coolingSetpoint", "heatingSetpoint"):
            value = _numeric_state(self.bridge_device, attribute)
            if value is not None:
                return value
        return None

    if _NATIVE_TEMPERATURE_API:
        native_temperature_unit = property(_reported_temperature_unit)
        native_current_temperature = property(_reported_current_temperature)
        native_target_temperature = property(_reported_target_temperature)
    else:
        temperature_unit = property(_reported_temperature_unit)
        current_temperature = property(_reported_current_temperature)
        target_temperature = property(_reported_target_temperature)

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
        await self._async_set_thermostat_hvac_mode(hvac_mode)

    async def _async_set_thermostat_hvac_mode(self, hvac_mode: HVACMode) -> None:
        """Prefer the catalog's confirmed command over the observed web control."""
        controls = climate_controls(self.bridge_device) if self.bridge_device else []
        control = _mode_control(controls)
        options = _thermostat_mode_options(self.bridge_device)
        if options is not None:
            option = options.get(hvac_mode)
            if option is None:
                raise HomeAssistantError("SmartThings Web climate mode is unavailable")
            thermostat = thermostat_binding(self.bridge_device)
            if thermostat is not None and thermostat.mode_command is not None:
                await self._execute_descriptor(
                    thermostat.mode_command, thermostat.mode_state, [option]
                )
                return
            if control is not None:
                await self._execute(control, "setOption", [option])
                return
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
        if control is None or control.attribute != "targetTemperature":
            setpoint = _thermostat_setpoint(
                thermostat_binding(self.bridge_device), self.hvac_mode
            )
            if setpoint is not None:
                state, command = setpoint
                value: float | int = float(temperature)
                if value.is_integer():
                    value = int(value)
                elif command.arguments[0].schema.get("type") == "integer":
                    raise HomeAssistantError("SmartThings Web climate temperature is invalid")
                await self._execute_descriptor(command, state, [value])
                return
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
        """Turn the unit on through its exact power command or its only active mode."""
        binding = self._air_conditioner()
        if binding is None:
            hvac_mode = (
                self._thermostat_turn_on_mode() if self._thermostat_can_turn_off() else None
            )
            if hvac_mode is not None:
                await self._async_set_thermostat_hvac_mode(hvac_mode)
                return
        if binding is None or not binding.has_power:
            raise HomeAssistantError("SmartThings Web climate power control is unavailable")
        await self._async_ac_power(binding, True)

    async def async_turn_off(self) -> None:
        """Turn the unit off through its exact power command or its off mode."""
        binding = self._air_conditioner()
        if binding is None and self._thermostat_can_turn_off():
            await self._async_set_thermostat_hvac_mode(HVACMode.OFF)
            return
        if binding is None or not binding.has_power:
            raise HomeAssistantError("SmartThings Web climate power control is unavailable")
        await self._async_ac_power(binding, False)

    def _thermostat_can_turn_off(self) -> bool:
        """Return whether an off mode can really be sent to this thermostat."""
        device = self.bridge_device
        if device is None:
            return False
        options = _thermostat_mode_options(device)
        if options is not None:
            return HVACMode.OFF in options
        control = _mode_control(climate_controls(device))
        return control is not None and _bridge_mode_for_hvac(control, HVACMode.OFF) is not None

    def _thermostat_turn_on_mode(self) -> HVACMode | None:
        """Return the only mode "on" can mean; never guess between several."""
        active = {mode for mode in self.hvac_modes if mode != HVACMode.OFF}
        return next(iter(active)) if len(active) == 1 else None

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


def _thermostat_mode_options(device: BridgeDevice | None) -> dict[HVACMode, str] | None:
    """Map each supported HVAC mode to the exact thermostatMode value to send.

    ``supportedThermostatModes`` decides when the thermostat reports it; the
    web control lists every mode of the capability, also ones the unit lacks.
    None keeps the plain web-control behaviour for thermostats that publish
    neither supported modes nor a usable catalog command.
    """
    thermostat = thermostat_binding(device)
    if device is None or thermostat is None:
        return None
    supported = _string_list(
        thermostat.supported_state.value if thermostat.supported_state is not None else None
    )
    control = _mode_control(climate_controls(device))
    if thermostat.mode_command is not None:
        candidates = supported or (list(control.options) if control is not None else [])
        enum = thermostat.mode_command.arguments[0].schema.get("enum")
        if isinstance(enum, list):
            candidates = [value for value in candidates if value in enum]
    elif supported and control is not None:
        # The Bridge accepts only the exact options this control was observed with.
        observed = {_normalize_mode(option): option for option in control.options}
        candidates = [
            observed[_normalize_mode(value)]
            for value in supported
            if _normalize_mode(value) in observed
        ]
    else:
        return None
    normalized = {_normalize_mode(value): value for value in candidates}
    result: dict[HVACMode, str] = {}
    for value in candidates:
        hvac_mode = THERMOSTAT_MODE_TO_HVAC.get(_normalize_mode(value))
        if hvac_mode is None or hvac_mode in result:
            continue
        result[hvac_mode] = next(
            normalized[option]
            for option in THERMOSTAT_HVAC_OPTIONS[hvac_mode]
            if option in normalized
        )
    return result or None


def _thermostat_setpoint(
    thermostat: ThermostatBinding | None, hvac_mode: HVACMode | None
) -> tuple[BridgeState, BridgeCommandDescriptor] | None:
    """Return the setpoint of the current mode, or the only one there is."""
    if thermostat is None:
        return None
    heating = _setpoint_pair(thermostat.heating_state, thermostat.heating_command)
    cooling = _setpoint_pair(thermostat.cooling_state, thermostat.cooling_command)
    if hvac_mode == HVACMode.HEAT and thermostat.heating_state is not None:
        return heating
    if hvac_mode == HVACMode.COOL and thermostat.cooling_state is not None:
        return cooling
    present = [
        (state, pair)
        for state, pair in (
            (thermostat.heating_state, heating),
            (thermostat.cooling_state, cooling),
        )
        if state is not None
    ]
    # A heating-only unit can still publish an always-empty cooling setpoint.
    present = [item for item in present if item[0].value is not None] or present
    return present[0][1] if len(present) == 1 else None


def _setpoint_pair(
    state: BridgeState | None, command: BridgeCommandDescriptor | None
) -> tuple[BridgeState, BridgeCommandDescriptor] | None:
    return (state, command) if state is not None and command is not None else None


def _string_list(value: object) -> list[str]:
    """Return exact strings; "emergency heat" must not be split at its space."""
    if not isinstance(value, (list, tuple)):
        return []
    return [item for item in value if isinstance(item, str) and item.strip()]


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
