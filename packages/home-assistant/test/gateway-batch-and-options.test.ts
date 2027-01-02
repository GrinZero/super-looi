import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HomeControlCommand, HomeEntityDefinition, HomeStateSnapshot } from "@super-looi/contracts";
import {
  DirectMiotTransportAdapter,
  HomeAssistantGateway,
  InMemoryHaTransportAdapter,
  MiotHttpClient,
  MiotSpecResolver,
  executeHomeVoiceTool,
  listHomeDevices,
  type HaTransportAdapter,
} from "../src/index.js";
import { jsonResponse, lightSpec, lightUrn, specProperty } from "./miot-fixtures.js";

function makeEntity(
  entity_id: string,
  domain: string,
  supported_features: string[],
  extra: Partial<HomeEntityDefinition> = {},
): HomeEntityDefinition {
  return {
    entity_id,
    friendly_name: entity_id,
    room: "大厅",
    domain,
    supported_features,
    is_whitelisted: true,
    max_state_age_ms: 15000,
    ...extra,
  };
}

describe("M1-B: Batched getStates, Concurrent Discovery, Read Errors & ExecuteCommandOptions", () => {
  it("listHomeDevices uses 1 batched fetchStates call per page with zero N+1 fetchState calls", async () => {
    const entities = Array.from({ length: 40 }, (_, idx) =>
      makeEntity(`light.lamp_${String(idx).padStart(2, "0")}`, "light", ["turn_on", "turn_off"], {
        friendly_name: `大厅灯 ${idx}`,
      }),
    );
    const now = new Date().toISOString();
    let singleReads = 0;
    const batchCalls: string[][] = [];
    const transport: HaTransportAdapter = {
      async fetchState() {
        singleReads += 1;
        return null;
      },
      async fetchStates(entityIds) {
        batchCalls.push([...entityIds]);
        return entityIds.map((entity_id) => ({
          entity_id,
          state: "on",
          attributes: {},
          last_changed: now,
          last_updated: now,
        }));
      },
      async callService() {
        return { success: true };
      },
      isHealthy: () => true,
      getLastVerifiedAt: () => now,
    };

    const gateway = new HomeAssistantGateway({ transport, initialEntities: entities });

    const page0 = await listHomeDevices("", 0, gateway);
    assert.equal(page0.total, 40);
    assert.equal(page0.devices.length, 30);
    assert.equal(page0.next_offset, 30);

    const page1 = await executeHomeVoiceTool("list_home_devices", { query: "", offset: 30 }, gateway) as {
      total: number;
      devices: Array<{ entity_id: string; snapshot: HomeStateSnapshot | null }>;
      next_offset: number | null;
    };
    assert.equal(page1.total, 40);
    assert.equal(page1.devices.length, 10);
    assert.equal(page1.next_offset, null);

    assert.equal(singleReads, 0);
    assert.equal(batchCalls.length, 2);
    assert.equal(batchCalls[0].length, 30);
    assert.equal(batchCalls[1].length, 10);
    assert.equal(page0.devices[0].snapshot?.state, "on");
  });

  it("listHomeDevices falls back to 1 listStates call when fetchStates is absent", async () => {
    const entities = Array.from({ length: 5 }, (_, idx) =>
      makeEntity(`switch.plug_${idx}`, "switch", ["turn_on", "turn_off"]),
    );
    const now = new Date().toISOString();
    let singleReads = 0;
    let listCalls = 0;
    const transport: HaTransportAdapter = {
      async fetchState() {
        singleReads += 1;
        return null;
      },
      async listStates() {
        listCalls += 1;
        return entities.map((e) => ({
          entity_id: e.entity_id,
          state: "off",
          attributes: {},
          last_changed: now,
          last_updated: now,
        }));
      },
      async callService() {
        return { success: true };
      },
      isHealthy: () => true,
      getLastVerifiedAt: () => now,
    };

    const gateway = new HomeAssistantGateway({ transport, initialEntities: entities });
    const res = await listHomeDevices("", 0, gateway);
    assert.equal(res.devices.length, 5);
    assert.equal(singleReads, 0);
    assert.equal(listCalls, 1);
  });

  it("DirectMiotTransportAdapter.fetchStates reads only requested entityIds in 1 batched prop/get", async () => {
    const propGetBatches: Array<Array<{ did: string; siid: number; piid: number }>> = [];
    const network: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "miot-spec.org") return new Response(JSON.stringify(lightSpec()));
      if (url.pathname.endsWith("/gethome")) {
        return jsonResponse({
          homelist: [{ id: "h1", name: "家", dids: ["lamp.1", "lamp.2", "lamp.3"], roomlist: [] }],
        });
      }
      if (url.pathname.endsWith("/device_list_page")) {
        return jsonResponse({
          list: [
            { did: "lamp.1", name: "灯1", model: "test.light", spec_type: lightUrn, isOnline: true },
            { did: "lamp.2", name: "灯2", model: "test.light", spec_type: lightUrn, isOnline: true },
            { did: "lamp.3", name: "灯3", model: "test.light", spec_type: lightUrn, isOnline: true },
          ],
        });
      }
      if (url.pathname.endsWith("/prop/get")) {
        const params = JSON.parse(String(init?.body)).params as Array<{ did: string; siid: number; piid: number }>;
        propGetBatches.push(params);
        return jsonResponse(params.map((p) => ({ ...p, code: 0, value: p.piid === 1 ? true : p.piid === 2 ? 50 : 4000 })));
      }
      throw new Error(`unexpected ${url.pathname}`);
    };
    const transport = new DirectMiotTransportAdapter({
      client: new MiotHttpClient({ fetch: network, getAccessToken: async () => "token" }),
      specs: new MiotSpecResolver({ fetch: network }),
      allowedEntities: ["*"],
    });
    const entities = await transport.discover();
    assert.equal(entities.length, 3);

    const subset = await transport.fetchStates([entities[0].entity_id, entities[2].entity_id]);
    assert.equal(subset.length, 2);
    assert.equal(propGetBatches.length, 1);
    assert.deepEqual(new Set(propGetBatches[0].map((p) => p.did)), new Set(["lamp.1", "lamp.3"]));
    assert.equal(subset[0].state, "on");
  });

  it("DirectMiotTransportAdapter.discover resolves 24 unique URNs concurrently in < 200ms and isolates failures", async () => {
    let inflight = 0;
    let maxInflight = 0;
    const specFetches: string[] = [];
    const urnFor = (idx: number) => `urn:miot-spec-v2:device:light:0000A001:test-m${idx}:1`;
    const failingUrn = urnFor(23);

    const network: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "miot-spec.org") {
        const urn = url.searchParams.get("type")!;
        specFetches.push(urn);
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inflight -= 1;
        if (urn === failingUrn) {
          return new Response(JSON.stringify({}), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            type: urn,
            services: [
              {
                iid: 2,
                type: "urn:miot-spec-v2:service:light:00007802:test:1",
                description: "Light",
                properties: [specProperty(1, "on", "bool", { access: ["read", "write"] })],
              },
            ],
          }),
        );
      }
      if (url.pathname.endsWith("/gethome")) {
        return jsonResponse({ homelist: [] });
      }
      if (url.pathname.endsWith("/device_list_page")) {
        // 24 unique URNs across 26 devices (2 share urn 0)
        const devices = Array.from({ length: 24 }, (_, idx) => ({
          did: `dev.${idx}`,
          name: `灯 ${idx}`,
          model: `test.light.${idx}`,
          spec_type: urnFor(idx),
          isOnline: true,
        }));
        devices.push(
          { did: "dev.dup0", name: "灯 dup0", model: "test.light.0", spec_type: urnFor(0), isOnline: true },
          { did: "dev.dup_fail", name: "灯 dupFail", model: "test.light.23", spec_type: failingUrn, isOnline: true },
        );
        return jsonResponse({ list: devices });
      }
      throw new Error(`unexpected ${url.pathname}`);
    };

    const transport = new DirectMiotTransportAdapter({
      client: new MiotHttpClient({ fetch: network, getAccessToken: async () => "token" }),
      specs: new MiotSpecResolver({ fetch: network }),
      allowedEntities: ["*"],
    });

    const start = Date.now();
    const entities = await transport.discover();
    const elapsedMs = Date.now() - start;

    assert.ok(elapsedMs < 200, `Expected concurrent discovery < 200ms, got ${elapsedMs}ms`);
    assert.ok(maxInflight > 1 && maxInflight <= 8, `Expected 2..8 concurrent spec fetches, got ${maxInflight}`);
    assert.equal(specFetches.length, 24);
    assert.equal(entities.length, 24);
    assert.deepEqual(transport.getStatus().discoveryFailures, ["dev.23", "dev.dup_fail"]);
  });

  it("propagates both miot_read_errors and read_error into getStates() read_error", async () => {
    const network: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "miot-spec.org") return new Response(JSON.stringify(lightSpec()));
      if (url.pathname.endsWith("/gethome")) return jsonResponse({ homelist: [] });
      if (url.pathname.endsWith("/device_list_page")) {
        return jsonResponse({
          list: [{ did: "lamp.1", name: "阅读灯", model: "test.light", spec_type: lightUrn, isOnline: true }],
        });
      }
      if (url.pathname.endsWith("/prop/get")) {
        const params = JSON.parse(String(init?.body)).params as Array<{ did: string; siid: number; piid: number }>;
        return jsonResponse(
          params.map((p) =>
            p.piid === 2
              ? { ...p, code: -704042011 }
              : { ...p, code: 0, value: p.piid === 1 ? true : 4000 },
          ),
        );
      }
      throw new Error(`unexpected ${url.pathname}`);
    };
    const transport = new DirectMiotTransportAdapter({
      client: new MiotHttpClient({ fetch: network, getAccessToken: async () => "token" }),
      specs: new MiotSpecResolver({ fetch: network }),
      allowedEntities: ["*"],
    });
    const entities = await transport.discover();
    const gateway = new HomeAssistantGateway({ transport, initialEntities: entities });

    const all = await gateway.getStates();
    assert.equal(all.length, 1);
    assert.equal(all[0].read_error?.code, "miot_property_read_failed");
    assert.equal(all[0].read_error?.stage, "read");
    assert.ok(Array.isArray(all[0].read_error?.miot_read_errors));
    assert.equal((all[0].read_error?.miot_read_errors as Array<{ piid: number }> | undefined)?.[0]?.piid, 2);

    const subset = await gateway.getStates([entities[0].entity_id]);
    assert.equal(subset.length, 1);
    assert.equal(subset[0].read_error?.code, "miot_property_read_failed");
    assert.ok(Array.isArray(subset[0].read_error?.miot_read_errors));

    // Also preserve explicit snapshot.attributes.read_error alongside miot_read_errors
    const now = new Date().toISOString();
    const mergedGateway = new HomeAssistantGateway({
      initialEntities: [makeEntity("light.custom", "light", ["turn_on"])],
      transport: {
        async fetchState() { return null; },
        async fetchStates() {
          return [{
            entity_id: "light.custom",
            state: "on",
            attributes: {
              read_error: { stage: "read", code: "ha_partial_error" },
              miot_read_errors: [{ piid: 3, code: -704042011 }],
            },
            last_changed: now,
            last_updated: now,
          }];
        },
        async callService() { return { success: true }; },
        isHealthy: () => true,
        getLastVerifiedAt: () => now,
      },
    });
    const merged = await mergedGateway.getStates(["light.custom"]);
    assert.equal(merged[0].read_error?.code, "ha_partial_error");
    assert.ok(Array.isArray(merged[0].read_error?.miot_read_errors));
  });

  it("supports ExecuteCommandOptions pollIntervalsMs and safe skipPreRead semantics", async () => {
    // 1. pollIntervalsMs controls polling cadence and respects timeout_ms
    const now = () => new Date().toISOString();
    let pollCount = 0;
    const pollTimestamps: number[] = [];
    const pollTransport: HaTransportAdapter = {
      async fetchState() {
        pollCount += 1;
        if (pollCount === 1) {
          return { entity_id: "light.study_ceiling", state: "off", attributes: {}, last_changed: now(), last_updated: now() };
        }
        pollTimestamps.push(Date.now());
        const matched = pollCount >= 4;
        return {
          entity_id: "light.study_ceiling",
          state: matched ? "on" : "off",
          attributes: {},
          last_changed: now(),
          last_updated: now(),
        };
      },
      async callService() {
        return { success: true };
      },
      isHealthy: () => true,
      getLastVerifiedAt: () => now(),
    };
    const pollGateway = new HomeAssistantGateway({ transport: pollTransport });
    const startPoll = Date.now();
    const pollReceipt = await pollGateway.executeCommand(
      { entity_id: "light.study_ceiling", domain: "light", service: "turn_on", service_data: {}, timeout_ms: 500 },
      { pollIntervalsMs: [15, 25, 35] },
    );
    const totalPollMs = Date.now() - startPoll;
    assert.equal(pollReceipt.status, "verified");
    assert.equal(pollReceipt.outcome, "applied");
    assert.equal(pollTimestamps.length, 3);
    assert.ok(totalPollMs >= 65, `Expected pollIntervalsMs [15, 25, 35] >= 65ms, got ${totalPollMs}ms`);

    // 2. skipPreRead skips pre-read ONLY for press/send_message and never triggers !current -> true false verified
    const pressEntities = [
      makeEntity("button.instant", "button", ["press"]),
      makeEntity("button.sweep", "button", ["press"]),
      makeEntity("notify.speaker", "notify", ["send_message"]),
      makeEntity("switch.fan_power", "switch", ["turn_on", "turn_off"]),
    ];

    let fetchCount = 0;
    const scenarioTransport = (mode: "no_criterion" | "missing_criterion" | "true_criterion_unmatched" | "true_criterion_matched"): HaTransportAdapter => ({
      async fetchState(entityId) {
        fetchCount += 1;
        if (entityId === "switch.fan_power") {
          return { entity_id: entityId, state: "on", attributes: {}, last_changed: now(), last_updated: now() };
        }
        if (mode === "no_criterion") {
          return {
            entity_id: entityId,
            state: "idle",
            attributes: { has_status_criterion: false },
            last_changed: now(),
            last_updated: now(),
          };
        }
        if (mode === "missing_criterion") {
          return {
            entity_id: entityId,
            state: "idle",
            attributes: {},
            last_changed: now(),
            last_updated: now(),
          };
        }
        return {
          entity_id: entityId,
          state: "idle",
          attributes: {
            has_status_criterion: true,
            related_status: mode === "true_criterion_matched" ? "Sweeping" : "Charging Completed",
            expected_statuses: ["Sweeping"],
          },
          last_changed: now(),
          last_updated: now(),
        };
      },
      async callService() {
        return { success: true };
      },
      isHealthy: () => true,
      getLastVerifiedAt: () => now(),
    });

    // 2a. press with has_status_criterion === false -> 1 fetchState total (post-write only), returns action_accepted_no_state_criterion
    fetchCount = 0;
    const gNoCrit = new HomeAssistantGateway({ transport: scenarioTransport("no_criterion"), initialEntities: pressEntities });
    const rNoCrit = await gNoCrit.executeCommand(
      { entity_id: "button.instant", domain: "button", service: "press", service_data: {}, timeout_ms: 20 },
      { skipPreRead: true },
    );
    assert.equal(fetchCount, 1);
    assert.equal(rNoCrit.status, "unverified");
    assert.equal(rNoCrit.reason_code, "action_accepted_no_state_criterion");

    // 2b. send_message with has_status_criterion === false -> 1 fetchState total, returns action_accepted_no_state_criterion
    fetchCount = 0;
    const rNotifyNoCrit = await gNoCrit.executeCommand(
      { entity_id: "notify.speaker", domain: "notify", service: "send_message", service_data: {}, timeout_ms: 20 },
      { skipPreRead: true },
    );
    assert.equal(fetchCount, 1);
    assert.equal(rNotifyNoCrit.status, "unverified");
    assert.equal(rNotifyNoCrit.reason_code, "action_accepted_no_state_criterion");

    // 2c. press when has_status_criterion is undefined (e.g. InMemory) with skipPreRead -> must NOT trigger !current -> true false verified
    fetchCount = 0;
    const gMissingCrit = new HomeAssistantGateway({ transport: scenarioTransport("missing_criterion"), initialEntities: pressEntities });
    const rMissingCrit = await gMissingCrit.executeCommand(
      { entity_id: "button.instant", domain: "button", service: "press", service_data: {}, timeout_ms: 20 },
      { skipPreRead: true },
    );
    assert.equal(fetchCount, 1);
    assert.equal(rMissingCrit.status, "unverified");
    assert.equal(rMissingCrit.reason_code, "action_accepted_no_state_criterion");

    // 2d. press when has_status_criterion === true and unmatched -> stays unverified (never !current -> true)
    const gTrueUnmatched = new HomeAssistantGateway({ transport: scenarioTransport("true_criterion_unmatched"), initialEntities: pressEntities });
    const rTrueUnmatched = await gTrueUnmatched.executeCommand(
      { entity_id: "button.sweep", domain: "button", service: "press", service_data: {}, timeout_ms: 10 },
      { skipPreRead: true },
    );
    assert.equal(rTrueUnmatched.status, "unverified");
    assert.equal(rTrueUnmatched.reason_code, "action_accepted_state_unverified");

    // 2e. press when has_status_criterion === true and expected_statuses matches -> verified
    const gTrueMatched = new HomeAssistantGateway({ transport: scenarioTransport("true_criterion_matched"), initialEntities: pressEntities });
    const rTrueMatched = await gTrueMatched.executeCommand(
      { entity_id: "button.sweep", domain: "button", service: "press", service_data: {}, timeout_ms: 10 },
      { skipPreRead: true },
    );
    assert.equal(rTrueMatched.status, "verified");
    assert.equal(rTrueMatched.outcome, "applied");

    // 2f. Stateful write ignores skipPreRead: true and still performs live pre-read (returns noop when fresh state matches)
    fetchCount = 0;
    const rStateful = await gNoCrit.executeCommand(
      { entity_id: "switch.fan_power", domain: "switch", service: "turn_on", service_data: {}, timeout_ms: 10 },
      { skipPreRead: true },
    );
    assert.equal(fetchCount, 1);
    assert.equal(rStateful.status, "verified");
    assert.equal(rStateful.outcome, "noop");
  });

  it("validates and executes every ApplianceControlPrimitive service through executeCommand and matchesTarget", async () => {
    const oldTime = new Date(Date.now() - 1000).toISOString();
    const initialStates: Record<string, HomeStateSnapshot> = {
      "fan.living": {
        entity_id: "fan.living",
        state: "on",
        attributes: {
          oscillating: false,
          percentage: 25,
          preset_mode: "Straight Wind",
          direction: "reverse",
        },
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "climate.living": {
        entity_id: "climate.living",
        state: "heat",
        attributes: {
          temperature: 22,
          fan_mode: "low",
          swing_mode: "off",
          preset_mode: "eco",
        },
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "select.lamp_mode": {
        entity_id: "select.lamp_mode",
        state: "Reading",
        attributes: { options: ["Reading", "Computer"] },
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "number.kettle_temp": {
        entity_id: "number.kettle_temp",
        state: "50",
        attributes: { min: 40, max: 90, step: 0.5 },
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "light.desk": {
        entity_id: "light.desk",
        state: "off",
        attributes: { brightness: 50, color_temp_kelvin: 3000 },
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "switch.aux": {
        entity_id: "switch.aux",
        state: "off",
        attributes: {},
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "button.feeder": {
        entity_id: "button.feeder",
        state: "idle",
        attributes: {},
        last_changed: oldTime,
        last_updated: oldTime,
      },
      "notify.speaker": {
        entity_id: "notify.speaker",
        state: "idle",
        attributes: {},
        last_changed: oldTime,
        last_updated: oldTime,
      },
    };
    const transport = new InMemoryHaTransportAdapter(initialStates);
    const definitions: HomeEntityDefinition[] = [
      makeEntity("fan.living", "fan", ["turn_on", "turn_off", "oscillate", "set_percentage", "set_preset_mode", "set_direction"], {
        allowed_range: { percentage: [0, 100] },
      }),
      makeEntity("climate.living", "climate", ["turn_on", "turn_off", "set_temperature", "set_hvac_mode", "set_fan_mode", "set_swing_mode", "set_preset_mode"], {
        allowed_range: { temperature: [16, 31] },
      }),
      makeEntity("select.lamp_mode", "select", ["read", "select_option"]),
      makeEntity("number.kettle_temp", "number", ["read", "set_value"], { allowed_range: { value: [40, 90] } }),
      makeEntity("light.desk", "light", ["turn_on", "turn_off", "brightness", "color_temp"], {
        allowed_range: { brightness: [1, 255], color_temp_kelvin: [2700, 6500] },
      }),
      makeEntity("switch.aux", "switch", ["turn_on", "turn_off"]),
      makeEntity("button.feeder", "button", ["press"]),
      makeEntity("notify.speaker", "notify", ["send_message"]),
    ];

    const gateway = new HomeAssistantGateway({ transport, initialEntities: definitions });

    const commands: HomeControlCommand[] = [
      { entity_id: "fan.living", domain: "fan", service: "oscillate", service_data: { oscillating: true } },
      { entity_id: "fan.living", domain: "fan", service: "set_percentage", service_data: { percentage: 75 } },
      { entity_id: "fan.living", domain: "fan", service: "set_preset_mode", service_data: { preset_mode: "Natural Wind" } },
      { entity_id: "fan.living", domain: "fan", service: "set_direction", service_data: { direction: "forward" } },
      { entity_id: "climate.living", domain: "climate", service: "set_temperature", service_data: { temperature: 25.5 } },
      { entity_id: "climate.living", domain: "climate", service: "set_hvac_mode", service_data: { hvac_mode: "cool" } },
      { entity_id: "climate.living", domain: "climate", service: "set_fan_mode", service_data: { fan_mode: "auto" } },
      { entity_id: "climate.living", domain: "climate", service: "set_swing_mode", service_data: { swing_mode: "vertical" } },
      { entity_id: "climate.living", domain: "climate", service: "set_preset_mode", service_data: { preset_mode: "boost" } },
      { entity_id: "select.lamp_mode", domain: "select", service: "select_option", service_data: { option: "Computer" } },
      { entity_id: "number.kettle_temp", domain: "number", service: "set_value", service_data: { value: 65.5 } },
      { entity_id: "light.desk", domain: "light", service: "turn_on", service_data: { brightness: 180, color_temp_kelvin: 4000 } },
      { entity_id: "switch.aux", domain: "switch", service: "turn_on", service_data: {} },
      { entity_id: "switch.aux", domain: "switch", service: "turn_off", service_data: {} },
      { entity_id: "button.feeder", domain: "button", service: "press", service_data: {} },
      { entity_id: "notify.speaker", domain: "notify", service: "send_message", service_data: {} },
    ];

    for (const cmd of commands) {
      const receipt = await gateway.executeCommand(cmd);
      assert.equal(receipt.status, "verified", `Expected ${cmd.entity_id}.${cmd.service} to verify, got ${receipt.status}:${receipt.reason_code}`);
      assert.equal(receipt.outcome, "applied");
    }

    // Repeated oscillate & set_temperature resolve to fresh noop
    const oscNoop = await gateway.executeCommand({
      entity_id: "fan.living",
      domain: "fan",
      service: "oscillate",
      service_data: { oscillating: true },
    });
    assert.equal(oscNoop.status, "verified");
    assert.equal(oscNoop.outcome, "noop");

    const tempNoop = await gateway.executeCommand({
      entity_id: "climate.living",
      domain: "climate",
      service: "set_temperature",
      service_data: { temperature: 25.5 },
    });
    assert.equal(tempNoop.status, "verified");
    assert.equal(tempNoop.outcome, "noop");

    // Malformed extended payloads fail closed as rejected
    const badOsc = await gateway.executeCommand({
      entity_id: "fan.living",
      domain: "fan",
      service: "oscillate",
      service_data: { oscillating: "yes" },
    });
    assert.equal(badOsc.status, "rejected");
    assert.equal(badOsc.reason_code, "unsupported_home_command");
  });
});
