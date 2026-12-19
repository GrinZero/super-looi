import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHomeDashboardModel,
  compileHomeSemanticIndex,
} from "../../packages/home-devices/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_PATH = path.join(ROOT, "evals/fixtures/home-45-anonymized.json");
const OUT_DIR = path.join(ROOT, "tools/fastpath-train/data");

const raw = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
const records = raw.records ?? [];
const dashboard = buildHomeDashboardModel(records, undefined, "zh-CN");
const index = compileHomeSemanticIndex(dashboard.allAppliances, { nowMs: 0 });

let actionableCount = 0;
let metricCount = 0;
const fastpathEntities = [];

for (const entry of index.entries) {
  const app = dashboard.allAppliances.find((a) => a.id === entry.applianceId);
  const controls = [];
  for (const c of entry.controls) {
    if (c.kind === "metric") {
      metricCount += 1;
    } else {
      actionableCount += 1;
    }
    const prim = c.primitive;
    controls.push({
      id: c.controlId,
      entityId: c.entityId,
      domain: c.domain,
      kind: c.kind,
      tier: c.tier,
      label: c.label,
      riskTier: c.riskTier,
      riskReasons: c.riskReasons,
      role: prim.role ?? null,
      service: prim.service ?? null,
      parameterKey: prim.parameterKey ?? null,
      min: prim.min ?? null,
      max: prim.max ?? null,
      step: prim.step ?? null,
      unit: prim.unit ?? null,
      options: (prim.options ?? []).map((o) => ({
        value: String(o.value),
        label: String(o.label ?? o.value),
      })),
    });
  }

  fastpathEntities.push({
    entityId: app?.primaryEntityId ?? controls[0]?.entityId ?? entry.applianceId,
    applianceId: entry.applianceId,
    name: entry.name,
    coreName: entry.coreName,
    aliases: entry.aliases,
    room: entry.inferredRoom ?? entry.assignedRoom,
    assignedRoom: entry.assignedRoom,
    inferredRoom: entry.inferredRoom ?? null,
    roomAliases: entry.roomAliases,
    domain: app?.primaryEntityId?.split(".")[0] ?? controls[0]?.domain ?? "switch",
    semanticCategory: entry.semanticCategory,
    riskTier: entry.riskTier,
    controls,
  });
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(
  path.join(OUT_DIR, "home_45_compiled.json"),
  JSON.stringify(
    {
      deviceCount: index.entries.length,
      actionableControlCount: actionableCount,
      metricCount,
      entities: fastpathEntities,
    },
    null,
    2,
  ),
);

console.log(
  `Extracted ${index.entries.length} devices, ${actionableCount} actionable controls, ${metricCount} metrics -> tools/fastpath-train/data/home_45_compiled.json`,
);
