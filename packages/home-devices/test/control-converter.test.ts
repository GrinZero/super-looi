import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HomeControlValidationError,
  primitiveToHomeCommand,
  quantizeRangeValue,
  type ActionControlPrimitive,
  type ChoiceControlPrimitive,
  type MetricControlPrimitive,
  type RangeControlPrimitive,
  type ToggleControlPrimitive,
} from "../src/index.js";

describe("quantizeRangeValue", () => {
  it("rounds cleanly with .toFixed(8) matching quantizeMiot without floating-point drift", () => {
    assert.equal(quantizeRangeValue(26.5, 16, 31, 0.5), 26.5);
    assert.equal(quantizeRangeValue(0.30000000000000004, 0, 1, 0.1), 0.3);
    assert.equal(quantizeRangeValue(6400, 2000, 9000, 300), 6500);
    assert.equal(quantizeRangeValue(100, 1, 100, 10), 91);
    assert.equal(quantizeRangeValue(15, 16, 31, 0.5), 16);
    assert.equal(quantizeRangeValue(40, 16, 31, 0.5), 31);
  });
});

describe("primitiveToHomeCommand", () => {
  it("converts toggle primitives and rejects missing or non-boolean targets", () => {
    const powerToggle: ToggleControlPrimitive = {
      kind: "toggle",
      id: "switch.hall_light:power",
      label: "电源开关",
      entityId: "switch.hall_light",
      domain: "switch",
      serviceOn: "turn_on",
      serviceOff: "turn_off",
      isOn: false,
      controllable: true,
      role: "primary_power",
    };

    assert.deepEqual(primitiveToHomeCommand(powerToggle, true), {
      command: {
        entity_id: "switch.hall_light",
        domain: "switch",
        service: "turn_on",
        service_data: {},
      },
      actualTargetValue: true,
    });

    assert.deepEqual(primitiveToHomeCommand(powerToggle, false), {
      command: {
        entity_id: "switch.hall_light",
        domain: "switch",
        service: "turn_off",
        service_data: {},
      },
      actualTargetValue: false,
    });

    const swingToggle: ToggleControlPrimitive = {
      kind: "toggle",
      id: "fan.desk:oscillate",
      label: "左右摆风",
      entityId: "fan.desk",
      domain: "fan",
      serviceOn: "oscillate",
      serviceOff: "oscillate",
      serviceDataOn: { oscillating: true },
      serviceDataOff: { oscillating: false },
      isOn: false,
      controllable: true,
      role: "swing",
    };

    assert.deepEqual(primitiveToHomeCommand(swingToggle, true), {
      command: {
        entity_id: "fan.desk",
        domain: "fan",
        service: "oscillate",
        service_data: { oscillating: true },
      },
      actualTargetValue: true,
    });

    assert.throws(
      () => primitiveToHomeCommand(powerToggle, undefined),
      (err: unknown) =>
        err instanceof HomeControlValidationError &&
        err.stage === "home.command_conversion" &&
        err.code === "ERR_INVALID_TARGET_VALUE",
    );

    assert.throws(
      () => primitiveToHomeCommand({ ...powerToggle, controllable: false }, true),
      (err: unknown) =>
        err instanceof HomeControlValidationError &&
        err.stage === "home.command_conversion" &&
        err.code === "ERR_UNCONTROLLABLE",
    );
  });

  it("enforces Fail-Closed strict mode and explicit clamp mode on range primitives", () => {
    const thermostat: RangeControlPrimitive = {
      kind: "range",
      id: "thermostat",
      label: "目标温度",
      entityId: "climate.hall_ac",
      domain: "climate",
      service: "set_temperature",
      parameterKey: "temperature",
      value: 26,
      min: 16,
      max: 31,
      step: 0.5,
      unit: "°C",
      controllable: true,
    };

    assert.deepEqual(primitiveToHomeCommand(thermostat, 24.4), {
      command: {
        entity_id: "climate.hall_ac",
        domain: "climate",
        service: "set_temperature",
        service_data: { temperature: 24.5 },
      },
      actualTargetValue: 24.5,
    });

    assert.throws(
      () => primitiveToHomeCommand(thermostat, 35),
      (err: unknown) =>
        err instanceof HomeControlValidationError &&
        err.stage === "home.command_conversion" &&
        err.code === "ERR_VALUE_OUT_OF_RANGE",
    );

    assert.throws(
      () => primitiveToHomeCommand(thermostat, Number.NaN),
      (err: unknown) =>
        err instanceof HomeControlValidationError &&
        err.code === "ERR_INVALID_TARGET_VALUE",
    );

    assert.deepEqual(primitiveToHomeCommand(thermostat, 35, { mode: "clamp" }), {
      command: {
        entity_id: "climate.hall_ac",
        domain: "climate",
        service: "set_temperature",
        service_data: { temperature: 31 },
      },
      actualTargetValue: 31,
    });
  });

  it("matches home-actions.ts light brightness and color_temp conversion identically", () => {
    const brightness: RangeControlPrimitive = {
      kind: "range",
      id: "brightness",
      label: "亮度",
      entityId: "light.study_ceiling",
      domain: "light",
      service: "turn_on",
      parameterKey: "brightness_pct",
      value: 50,
      min: 1,
      max: 100,
      step: 1,
      unit: "%",
      controllable: true,
    };

    assert.deepEqual(primitiveToHomeCommand(brightness, 50), {
      command: {
        entity_id: "light.study_ceiling",
        domain: "light",
        service: "turn_on",
        service_data: { brightness: 128 },
      },
      actualTargetValue: 50,
    });

    assert.deepEqual(primitiveToHomeCommand(brightness, 150, { mode: "clamp" }), {
      command: {
        entity_id: "light.study_ceiling",
        domain: "light",
        service: "turn_on",
        service_data: { brightness: 255 },
      },
      actualTargetValue: 100,
    });

    const colorTemp: RangeControlPrimitive = {
      kind: "range",
      id: "color_temp",
      label: "色温",
      entityId: "light.study_ceiling",
      domain: "light",
      service: "turn_on",
      parameterKey: "color_temp_kelvin",
      value: 4000,
      min: 2200,
      max: 6500,
      step: 100,
      unit: "K",
      controllable: true,
    };

    assert.deepEqual(primitiveToHomeCommand(colorTemp, 4540), {
      command: {
        entity_id: "light.study_ceiling",
        domain: "light",
        service: "turn_on",
        service_data: { color_temp_kelvin: 4500 },
      },
      actualTargetValue: 4500,
    });
  });

  it("handles choice options, percentage numeric coercion, action triggers, and metric rejection", () => {
    const modeChoice: ChoiceControlPrimitive = {
      kind: "choice",
      id: "mode",
      label: "工作模式",
      entityId: "climate.hall_ac",
      domain: "climate",
      service: "set_hvac_mode",
      parameterKey: "hvac_mode",
      currentValue: "cool",
      currentLabel: "制冷",
      options: [
        { value: "cool", label: "制冷" },
        { value: "heat", label: "制热" },
        { value: "dry", label: "除湿" },
      ],
      controllable: true,
    };

    assert.deepEqual(primitiveToHomeCommand(modeChoice, "制热"), {
      command: {
        entity_id: "climate.hall_ac",
        domain: "climate",
        service: "set_hvac_mode",
        service_data: { hvac_mode: "heat" },
      },
      actualTargetValue: "heat",
    });

    assert.deepEqual(primitiveToHomeCommand(modeChoice, "COOL"), {
      command: {
        entity_id: "climate.hall_ac",
        domain: "climate",
        service: "set_hvac_mode",
        service_data: { hvac_mode: "cool" },
      },
      actualTargetValue: "cool",
    });

    assert.throws(
      () => primitiveToHomeCommand(modeChoice, "暴风模式"),
      (err: unknown) =>
        err instanceof HomeControlValidationError && err.code === "ERR_UNKNOWN_OPTION",
    );

    const fanPct: ChoiceControlPrimitive = {
      kind: "choice",
      id: "fan_level",
      label: "风速档位",
      entityId: "fan.study_fan",
      domain: "fan",
      service: "set_percentage",
      parameterKey: "percentage",
      currentValue: "50",
      currentLabel: "2档",
      options: [
        { value: "25", label: "1档" },
        { value: "50", label: "2档" },
        { value: "75", label: "3档" },
        { value: "100", label: "4档" },
      ],
      controllable: true,
    };

    assert.deepEqual(primitiveToHomeCommand(fanPct, "3档"), {
      command: {
        entity_id: "fan.study_fan",
        domain: "fan",
        service: "set_percentage",
        service_data: { percentage: 75 },
      },
      actualTargetValue: 75,
    });

    const actionPrim: ActionControlPrimitive = {
      kind: "action",
      id: "button.vacuum_start",
      label: "清扫",
      entityId: "button.vacuum_start",
      domain: "button",
      service: "press",
    };

    assert.deepEqual(primitiveToHomeCommand(actionPrim), {
      command: {
        entity_id: "button.vacuum_start",
        domain: "button",
        service: "press",
        service_data: {},
      },
      actualTargetValue: null,
    });

    const metricPrim: MetricControlPrimitive = {
      kind: "metric",
      id: "metric:temperature",
      label: "温度",
      value: "26.5°C",
      numericValue: 26.5,
      unit: "°C",
    };

    assert.throws(
      () => primitiveToHomeCommand(metricPrim, 25),
      (err: unknown) =>
        err instanceof HomeControlValidationError &&
        err.stage === "home.command_conversion" &&
        err.code === "ERR_READONLY_METRIC",
    );
  });
});
