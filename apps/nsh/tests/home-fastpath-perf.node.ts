import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import type { HomeControlCommand, HomeEntityDefinition, HomeStateSnapshot } from "@super-looi/contracts";
import {
  DirectMiotTransportAdapter,
  HomeAssistantGateway,
  MiotHttpClient,
  MiotSpecResolver,
  listHomeDevices,
  type HaTransportAdapter,
} from "@super-looi/home-assistant";
import type { RawHomeEntityRecord } from "@super-looi/home-devices";
import { HomeRuntime, type HomeVault } from "../runtime/home.js";

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "../../../evals/fixtures/home-45-anonymized.json",
);

interface AnonymizedFixture {
  readonly schemaVersion: 1;
  readonly cameraDeviceIds: readonly string[];
  readonly records: readonly RawHomeEntityRecord[];
}

function createMemoryVault(initial?: Record<string, string>): HomeVault {
  const slots = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (k) => slots.get(k) ?? "",
    set: (k, v) => {
      slots.set(k, v);
    },
    remove: (k) => {
      slots.delete(k);
    },
  };
}

function createMemoryCache(initial?: Record<string, string>) {
  const slots = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (k: string) => slots.get(k) ?? null,
    set: (k: string, v: string) => {
      slots.set(k, v);
    },
    remove: (k: string) => {
      slots.delete(k);
    },
    clear: () => {
      slots.clear();
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function miotResponse(result: unknown): Response {
  return jsonResponse({ code: 0, result });
}

describe("Phase 1 Home Fast-Path Perf & Concurrency Benchmarks", () => {
  it("listHomeDevices() on 45 devices issues <= 2 batch fetchStates/listStates calls with zero N+1 fetchState", async () => {
    const now = new Date().toISOString();
    const entities45: HomeEntityDefinition[] = Array.from({ length: 45 }, (_, idx) => ({
      entity_id: `light.anon_dev_${String(idx + 1).padStart(2, "0")}`,
      friendly_name: `测试设备 ${idx + 1}`,
      room: idx < 26 ? "大厅" : idx < 34 ? "天台" : idx < 40 ? "杂物间" : "卧室",
      domain: "light",
      supported_features: ["turn_on", "turn_off"],
      is_whitelisted: true,
      max_state_age_ms: 15000,
    }));

    // 1. Batched fetchStates path across all 45 devices (page 0: 30, page 1: 15)
    let singleReads = 0;
    const fetchStatesBatches: string[][] = [];
    const batchTransport: HaTransportAdapter = {
      async fetchState() {
        singleReads += 1;
        return null;
      },
      async fetchStates(entityIds) {
        fetchStatesBatches.push([...entityIds]);
        return entityIds.map((entity_id) => ({
          entity_id,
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

    const batchGateway = new HomeAssistantGateway({
      transport: batchTransport,
      initialEntities: entities45,
    });
    const page0 = await listHomeDevices("", 0, batchGateway);
    assert.equal(page0.total, 45);
    assert.equal(page0.devices.length, 30);
    assert.equal(page0.next_offset, 30);

    const page1 = await listHomeDevices("", page0.next_offset!, batchGateway);
    assert.equal(page1.devices.length, 15);
    assert.equal(page1.next_offset, null);

    assert.equal(singleReads, 0);
    assert.ok(fetchStatesBatches.length <= 2, `Expected <= 2 batch calls, got ${fetchStatesBatches.length}`);
    assert.equal(fetchStatesBatches[0]!.length, 30);
    assert.equal(fetchStatesBatches[1]!.length, 15);

    // 2. Fallback listStates path (without fetchStates) also issues <= 2 batch calls and zero fetchState
    let listSingleReads = 0;
    let listStatesCalls = 0;
    const listTransport: HaTransportAdapter = {
      async fetchState() {
        listSingleReads += 1;
        return null;
      },
      async listStates() {
        listStatesCalls += 1;
        return entities45.map((e) => ({
          entity_id: e.entity_id,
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

    const listGateway = new HomeAssistantGateway({
      transport: listTransport,
      initialEntities: entities45,
    });
    const listPage0 = await listHomeDevices("", 0, listGateway);
    const listPage1 = await listHomeDevices("", listPage0.next_offset!, listGateway);
    assert.equal(listPage0.devices.length + listPage1.devices.length, 45);
    assert.equal(listSingleReads, 0);
    assert.ok(listStatesCalls <= 2, `Expected <= 2 listStates calls, got ${listStatesCalls}`);
  });

  it("DirectMiotTransportAdapter.discover() resolves 35 unique URNs (30ms simulated Spec latency) in < 200ms", async () => {
    const urnFor = (idx: number) => `urn:miot-spec-v2:device:light:0000A001:anon-m${idx}:1`;
    let specFetches = 0;
    let inflight = 0;
    let maxInflight = 0;

    const network: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "miot-spec.org") {
        const urn = url.searchParams.get("type")!;
        specFetches += 1;
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inflight -= 1;
        return jsonResponse({
          type: urn,
          services: [
            {
              iid: 2,
              type: "urn:miot-spec-v2:service:light:00007802:test:1",
              description: "Light",
              properties: [
                {
                  iid: 1,
                  type: "urn:miot-spec-v2:property:on:00000006:test:1",
                  description: "Switch Status",
                  format: "bool",
                  access: ["read", "write"],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith("/gethome")) {
        return miotResponse({ homelist: [] });
      }
      if (url.pathname.endsWith("/device_list_page")) {
        // 45 total devices sharing 35 unique URNs
        const devices = Array.from({ length: 45 }, (_, idx) => ({
          did: `dev_${String(idx + 1).padStart(2, "0")}`,
          name: `灯 ${idx + 1}`,
          model: `anon.light.${idx % 35}`,
          spec_type: urnFor(idx % 35),
          isOnline: true,
        }));
        return miotResponse({ list: devices });
      }
      throw new Error(`unexpected request: ${url.href}`);
    };

    const transport = new DirectMiotTransportAdapter({
      client: new MiotHttpClient({ fetch: network, getAccessToken: async () => "anon_token" }),
      specs: new MiotSpecResolver({ fetch: network }),
      allowedEntities: ["*"],
    });

    const t0 = performance.now();
    const entities = await transport.discover();
    const elapsedMs = performance.now() - t0;

    assert.equal(entities.length, 45);
    assert.equal(specFetches, 35);
    assert.ok(maxInflight > 1 && maxInflight <= 8, `Expected bounded concurrency 2..8, got ${maxInflight}`);
    assert.ok(elapsedMs < 200, `Expected discover() across 35 unique URNs < 200ms, got ${elapsedMs.toFixed(1)}ms`);
  });

  it("HomeRuntime.control() isolates per-device queues: fast Device B (5ms) finishes in < 30ms behind slow Device A (150ms)", async () => {
    const now = () => new Date().toISOString();
    const states: HomeStateSnapshot[] = [
      {
        entity_id: "light.slow_a",
        state: "off",
        attributes: { friendly_name: "慢设备 A" },
        last_changed: now(),
        last_updated: now(),
      },
      {
        entity_id: "light.fast_b",
        state: "off",
        attributes: { friendly_name: "快设备 B" },
        last_changed: now(),
        last_updated: now(),
      },
    ];
    const metadata = new Map([
      ["light.slow_a", { device_id: "dev_slow_a", device_name: "慢设备 A", room: "大厅" }],
      ["light.fast_b", { device_id: "dev_fast_b", device_name: "快设备 B", room: "大厅" }],
    ]);

    const writeOrder: string[] = [];
    const runtime = new HomeRuntime({
      vault: createMemoryVault(),
      registry: async () => metadata,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/api/services/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { entity_id: string };
          const delayMs = body.entity_id === "light.slow_a" ? 150 : 5;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          writeOrder.push(body.entity_id);
          const item = states.find((s) => s.entity_id === body.entity_id);
          if (item) {
            item.state = url.endsWith("turn_off") ? "off" : "on";
            item.last_updated = now();
          }
          return jsonResponse([]);
        }
        if (url.endsWith("/api/states")) {
          return jsonResponse(states);
        }
        const entityId = url.split("/api/states/")[1] ?? "";
        return jsonResponse(states.find((s) => s.entity_id === entityId));
      },
    });

    await runtime.configure({
      mode: "external_ha",
      haUrl: "https://ha.anonymized.invalid",
      haToken: "anon_perf_token",
    });
    const conn = await runtime.connect();
    const connectionId = conn.connectionId!;

    try {
      const cmdA: HomeControlCommand = {
        entity_id: "light.slow_a",
        domain: "light",
        service: "turn_on",
        service_data: {},
        timeout_ms: 15,
      };
      const cmdB: HomeControlCommand = {
        entity_id: "light.fast_b",
        domain: "light",
        service: "turn_on",
        service_data: {},
        timeout_ms: 15,
      };

      const startB = performance.now();
      const promiseA = runtime.control(cmdA, { connectionId, requestId: "perf_slow_a" });
      const promiseB = runtime.control(cmdB, { connectionId, requestId: "perf_fast_b" });

      const resB = await promiseB;
      const elapsedB = performance.now() - startB;
      assert.equal(resB.receipt.status, "verified");
      assert.ok(elapsedB < 30, `Expected Device B to finish in < 30ms, got ${elapsedB.toFixed(1)}ms`);
      assert.deepEqual(writeOrder, ["light.fast_b"]);

      const resA = await promiseA;
      assert.equal(resA.receipt.status, "verified");
      assert.deepEqual(writeOrder, ["light.fast_b", "light.slow_a"]);
    } finally {
      runtime.close();
    }
  });

  it("HomeRuntime cold start builds 45-device / 245-primitive HomeSemanticIndex in < 10ms and warmUp() refreshes unhealthy owner", async () => {
    const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as AnonymizedFixture;
    const haUrl = "https://ha.anonymized.invalid";
    const haToken = "anon_perf_token";

    const saved = {
      version: 1,
      config: {
        mode: "external_ha",
        haUrl,
        region: "cn",
        callbackId: "11111111-2222-4333-8444-555555555555",
      },
      credentials: {
        [`ha:${haUrl}`]: haToken,
      },
    };
    const scope = createHash("sha256")
      .update(
        JSON.stringify({
          enabled: { direct_miot: false, external_ha: true, simulation: false },
          ha: [haUrl, haToken],
          miot: null,
        }),
      )
      .digest("hex");

    const cachedPayload = JSON.stringify({
      scope,
      records: fixture.records,
      cameraDeviceIds: fixture.cameraDeviceIds,
    });

    // JIT warm-up passes on throwaway instances so benchmark measures steady-state hydration
    for (let i = 0; i < 3; i++) {
      const throwaway = new HomeRuntime({
        vault: createMemoryVault({ home: JSON.stringify(saved) }),
        cache: createMemoryCache({ "dashboard-v1": cachedPayload }),
      });
      throwaway.close();
    }

    // 1. Cold-start HomeSemanticIndex hydration < 10ms (median of 5 steady-state instantiations)
    const samplesMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const vault = createMemoryVault({ home: JSON.stringify(saved) });
      const cache = createMemoryCache({ "dashboard-v1": cachedPayload });
      const t0 = performance.now();
      const coldRuntime = new HomeRuntime({ vault, cache });
      const elapsed = performance.now() - t0;
      samplesMs.push(elapsed);
      try {
        if (i === 0) {
          const idx = coldRuntime.getSemanticIndex();
          const totalPrimitives = idx.entries.reduce((sum, e) => sum + e.controls.length, 0);
          assert.equal(idx.entries.length, 45);
          assert.equal(totalPrimitives, 245);
        }
      } finally {
        coldRuntime.close();
      }
    }
    const sortedSamples = [...samplesMs].sort((a, b) => a - b);
    const coldStartMs = sortedSamples[Math.floor(sortedSamples.length / 2)]!;
    assert.ok(
      coldStartMs < 10,
      `Expected cold-start HomeSemanticIndex hydration p50 < 10ms, got ${coldStartMs.toFixed(2)}ms (samples=${samplesMs.map((s) => s.toFixed(2)).join(",")})`,
    );

    // 2. warmUp() refreshes stale/unhealthy owner when !transport.isHealthy()
    const now = () => new Date().toISOString();
    let failSingleRead = false;
    let statesFetches = 0;
    let lampState: "on" | "off" = "off";

    const liveStates = (): HomeStateSnapshot[] => [
      {
        entity_id: "light.warmup_lamp",
        state: lampState,
        attributes: { friendly_name: "大厅台灯" },
        last_changed: now(),
        last_updated: now(),
      },
    ];

    const warmRuntime = new HomeRuntime({
      vault: createMemoryVault(),
      registry: async () =>
        new Map([
          ["light.warmup_lamp", { device_id: "dev_warmup", device_name: "大厅台灯", room: "大厅" }],
        ]),
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/states")) {
          if (failSingleRead) {
            return new Response("Backend temporarily unavailable", { status: 503 });
          }
          statesFetches += 1;
          return jsonResponse(liveStates());
        }
        if (url.endsWith("/api/states/light.warmup_lamp")) {
          if (failSingleRead) {
            return new Response("Backend temporarily unavailable", { status: 503 });
          }
          return jsonResponse(liveStates()[0]);
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });

    try {
      await warmRuntime.configure({
        mode: "external_ha",
        haUrl,
        haToken,
      });
      await warmRuntime.connect();
      await warmRuntime.dashboard("zh-CN");
      assert.equal(warmRuntime.connection().healthy, true);
      const fetchesBefore = statesFetches;

      // Induce transport unhealthy state while owner remains attached
      failSingleRead = true;
      await warmRuntime.list("台灯", 0).catch(() => {});
      failSingleRead = false;
      assert.ok(warmRuntime.connection().connectionId !== null);
      assert.equal(warmRuntime.connection().healthy, false);

      // Update remote state and verify warmUp() refreshes snapshots & restores healthy=true
      lampState = "on";
      await warmRuntime.warmUp();

      assert.equal(warmRuntime.connection().healthy, true);
      assert.ok(statesFetches > fetchesBefore, "Expected warmUp() to perform batch states refresh");
      const updatedEntry = warmRuntime.getSemanticIndex().byEntityId.get("light.warmup_lamp");
      const powerCtrl = updatedEntry?.controls.find((c) => c.primitive.kind === "toggle");
      assert.equal(
        powerCtrl?.primitive.kind === "toggle" ? powerCtrl.primitive.isOn : undefined,
        true,
      );
    } finally {
      warmRuntime.close();
    }
  });
});
